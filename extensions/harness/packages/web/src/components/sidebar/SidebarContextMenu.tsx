import { selectThreadPath, type SessionListItem } from "@portable-devshell/harness-client-runtime";
import type { Project, Session } from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { clamp } from "../../lib/format.js";
import s from "../../styles/Shell.module.css";
import * as Ic from "../ui/Icons.js";
import { useDismissible } from "../ui/Popover.js";
import { copyClip, Monogram } from "../ui/Primitives.js";

export type SidebarMenuSub = "move" | "more";
export type SidebarContextMenuTarget =
    | {
          readonly kind: "session";
          readonly item: SessionListItem;
          readonly x: number;
          readonly y: number;
          readonly sub?: SidebarMenuSub;
      }
    | {
          readonly kind: "project";
          readonly project: Project;
          readonly x: number;
          readonly y: number;
      };

export interface SidebarContextMenuProps {
    readonly target: SidebarContextMenuTarget | null;
    readonly onClose: () => void;
    readonly onSetSub: (sub: SidebarMenuSub | undefined) => void;
    readonly onStartRename: (session: Session) => void;
    readonly onRequestDeleteSession: (session: Session) => void;
}

const tomorrowIso = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
};

export function SidebarContextMenu(props: SidebarContextMenuProps) {
    if (!props.target) return null;
    return <SidebarContextMenuBody {...props} target={props.target} />;
}

function SidebarContextMenuBody({
    target,
    onClose,
    onSetSub,
    onStartRename,
    onRequestDeleteSession,
}: Omit<SidebarContextMenuProps, "target"> & { readonly target: SidebarContextMenuTarget }) {
    const { client, notify, openNewThread, openSettings } = useHarness();
    const { overlay, projectsMap, threadPath } = useHarnessSelector(
        (st) => ({
            overlay: st.ui.overlay,
            projectsMap: st.server.projects,
            threadPath:
                target.kind === "session" &&
                (target.item.session.activeThreadId ?? target.item.activeThread?.id)
                    ? selectThreadPath(
                          st,
                          (target.item.session.activeThreadId ?? target.item.activeThread?.id)!,
                      )
                    : undefined,
        }),
        (a, b) =>
            a.overlay === b.overlay &&
            a.projectsMap === b.projectsMap &&
            a.threadPath === b.threadPath,
    );
    const { t } = useI18n();
    const run = useRunAction();
    const menuRef = useRef<HTMLDivElement | null>(null);

    useDismissible(true, onClose, { ref: menuRef, escapeCapture: true });
    useEffect(() => {
        if (overlay !== "none") onClose();
    }, [overlay, onClose]);
    useLayoutEffect(() => {
        const el = menuRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        el.style.left = `${Math.round(clamp(target.x, 8, Math.max(8, window.innerWidth - r.width - 8)))}px`;
        el.style.top = `${Math.round(clamp(target.y, 8, Math.max(8, window.innerHeight - r.height - 8)))}px`;
        el.style.visibility = "visible";
    }, [target]);

    const projects = Object.values(projectsMap).sort(
        (a, b) =>
            Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)) ||
            a.createdAt.localeCompare(b.createdAt),
    );
    const go = (fn: () => Promise<unknown>, msg?: string) => (onClose(), void run(fn, msg));
    const div = <div className={s.menuDivider} />;
    const mi = (
        icon: ReactNode,
        label: ReactNode,
        onClick: () => void,
        opts?: { readonly danger?: boolean; readonly trailing?: ReactNode },
    ) => (
        <button
            type="button"
            role="menuitem"
            className={`${s.menuItem}${opts?.danger ? ` ${s.menuItemDanger}` : ""}`}
            onClick={onClick}
        >
            {icon}
            <span className="h-ellipsis h-grow">{label}</span>
            {opts?.trailing}
        </button>
    );
    const copyVal = (val: string, msg?: string) => () => (
        copyClip(val),
        notify(msg ?? t("Copied"), "info"),
        onClose()
    );

    let body: ReactNode;
    if (target.kind === "project") {
        const p = target.project;
        const targetPath = `${p.instance}:${p.path}`;
        body = (
            <>
                {mi(
                    <Ic.PlusIcon size={13} />,
                    t("New Session"),
                    () => (onClose(), openNewThread({ mode: "session", projectId: p.id })),
                )}
                {mi(
                    <Ic.UsersIcon size={13} />,
                    t("Parallel multi-model…"),
                    () => (
                        onClose(),
                        openNewThread({ mode: "session", parallel: true, projectId: p.id })
                    ),
                )}
                {!p.isScratch &&
                    mi(
                        <Ic.SettingsIcon size={13} />,
                        t("Project Settings…"),
                        () => (onClose(), openSettings("projects", p.id)),
                    )}
                {p.path &&
                    mi(
                        <Ic.CopyIcon size={13} />,
                        t("Copy Target Path"),
                        copyVal(targetPath, t("Copied {path}", { path: targetPath })),
                    )}
                {!p.isScratch && div}
                {!p.isScratch &&
                    mi(
                        <Ic.TrashIcon size={13} />,
                        t("Delete Project"),
                        () => go(() => client.projects.delete({ projectId: p.id })),
                        { danger: true },
                    )}
            </>
        );
    } else if (target.sub === "move") {
        const { session } = target.item;
        body = (
            <>
                {mi(<Ic.ArrowLeftIcon size={13} />, t("Back"), () => onSetSub(undefined))}
                {div}
                {projects.map((p) => (
                    <button
                        key={p.id}
                        type="button"
                        role="menuitem"
                        disabled={p.id === session.projectId}
                        className={s.menuItem}
                        onClick={() =>
                            go(() =>
                                client.sessions.moveProject({
                                    sessionId: session.id,
                                    projectId: p.id,
                                }),
                            )
                        }
                    >
                        <Monogram name={p.name} seed={p.id || p.name} />
                        <span className="h-ellipsis h-grow">
                            {p.isScratch ? t("Scratch") : p.name}
                        </span>
                        {p.id === session.projectId && <Ic.CheckIcon size={13} />}
                    </button>
                ))}
            </>
        );
    } else {
        const { session, activeThread, pinned, unread, snoozed } = target.item;
        const alive = session.lifecycle === "alive";
        const sid = session.id;
        const tid = session.activeThreadId ?? activeThread?.id;
        const path =
            threadPath ??
            activeThread?.workspaceOverride?.path ??
            projectsMap[session.projectId]?.path ??
            `/${sid}/main`;
        const shareUrl =
            typeof window !== "undefined"
                ? `${window.location.origin}${window.location.pathname}?session=${encodeURIComponent(sid)}`
                : `?session=${encodeURIComponent(sid)}`;
        const snooze = (iso: string | null) =>
            go(async () => {
                await client.inbox.snooze({ sessionId: sid, snoozedUntil: iso });
                if (iso)
                    notify(t('Snoozed "{title}"', { title: session.title }), "info", () => {
                        void client.inbox.snooze({ sessionId: sid, snoozedUntil: null });
                    });
            });
        const reopen = () =>
            go(async () => {
                const { session: ns, thread: nt } = await client.sessions.fork({ sessionId: sid });
                client.navigate({ view: "chat", sessionId: ns.id, threadId: nt.id });
            });
        body = (
            <>
                {mi(<Ic.PinIcon size={13} />, t(pinned ? "Unpin" : "Pin"), () =>
                    go(() => client.inbox.pin({ sessionId: sid, pinned: !pinned })),
                )}
                {mi(
                    <Ic.PencilIcon size={13} />,
                    t("Rename…"),
                    () => (onClose(), onStartRename(session)),
                )}
                {mi(
                    alive ? <Ic.CheckIcon size={13} /> : <Ic.RotateCcwIcon size={13} />,
                    t(alive ? "Settle" : "Reopen"),
                    alive
                        ? () =>
                              go(
                                  () => client.sessions.settle({ sessionId: sid }),
                                  t('Settled "{title}"', { title: session.title }),
                              )
                        : reopen,
                )}
                {mi(
                    <Ic.CopyIcon size={13} />,
                    t("Copy Path"),
                    copyVal(path, t("Copied {path}", { path })),
                )}
                {projects.length > 1 &&
                    mi(<Ic.FolderIcon size={13} />, t("Move to Project…"), () => onSetSub("move"), {
                        trailing: <Ic.ChevronRightIcon size={12} className="h-muted-icon" />,
                    })}
                {mi(<Ic.MoreVerticalIcon size={13} />, t("More"), () => onSetSub("more"), {
                    trailing: <Ic.ChevronRightIcon size={12} className="h-muted-icon" />,
                })}
                {div}
                {mi(
                    <Ic.TrashIcon size={13} />,
                    t("Delete"),
                    () => (onClose(), onRequestDeleteSession(session)),
                    { danger: true },
                )}
            </>
        );
        if (target.sub === "more") {
            body = (
                <>
                    {mi(<Ic.ArrowLeftIcon size={13} />, t("Back"), () => onSetSub(undefined))}
                    {div}
                    {mi(
                        <Ic.MessageSquareIcon size={13} />,
                        t(unread ? "Mark Read" : "Mark Unread"),
                        () =>
                            go(() => client.inbox.markUnread({ sessionId: sid, unread: !unread })),
                    )}
                    {mi(<Ic.SparklesIcon size={13} />, t("Regenerate Title"), () =>
                        go(() => client.sessions.regenerateTitle({ sessionId: sid })),
                    )}
                    {alive &&
                        mi(
                            <Ic.ClockIcon size={13} />,
                            snoozed ? t("Wake from Snooze") : t("Snooze (1h)"),
                            () =>
                                snooze(
                                    snoozed ? null : new Date(Date.now() + 3_600_000).toISOString(),
                                ),
                        )}
                    {alive &&
                        !snoozed &&
                        mi(<Ic.ClockIcon size={13} />, t("Snooze (Tomorrow)"), () =>
                            snooze(tomorrowIso()),
                        )}
                    {div}
                    {mi(<Ic.CopyIcon size={13} />, t("Copy Link"), copyVal(shareUrl))}
                    {mi(<Ic.CopyIcon size={13} />, t("Copy Thread ID"), copyVal(tid ?? sid))}
                    {mi(
                        <Ic.FileIcon size={13} />,
                        t("Copy Transcript Path"),
                        copyVal(tid ? `${sid}/${tid}.jsonl` : `${sid}.jsonl`),
                    )}
                    {div}
                    {mi(
                        <Ic.ArchiveIcon size={13} />,
                        t(session.lifecycle === "archived" ? "Reopen" : "Archive"),
                        session.lifecycle === "archived"
                            ? reopen
                            : () =>
                                  go(
                                      () => client.sessions.archive({ sessionId: sid }),
                                      t('Archived "{title}"', { title: session.title }),
                                  ),
                    )}
                </>
            );
        }
    }

    const node = (
        <div
            ref={menuRef}
            role="menu"
            aria-label={t("Thread actions")}
            data-testid="sidebar-context-menu"
            className={s.contextMenu}
            style={{ left: target.x, top: target.y, visibility: "hidden" }}
        >
            {body}
        </div>
    );
    return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}
