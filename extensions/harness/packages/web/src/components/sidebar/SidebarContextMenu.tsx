import type * as C from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from "react";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { copyClip, Monogram, useDismissible } from "../ui/Primitives.js";
import {
    getThreadLink,
    type MenuState,
    type PendingDel,
    type SidebarProps,
} from "./SidebarRows.js";

type MenuRow = "div" | readonly [ReactNode, string, () => void, ("danger" | "mono")?];

const tomorrowIso = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
};

export function SidebarContextMenu({
    menu,
    p,
    onClose,
    onStartRename,
    onPendingDel,
}: {
    menu: MenuState;
    p: SidebarProps;
    onClose: () => void;
    onStartRename: (t: C.ThreadRecord) => void;
    onPendingDel: (d: PendingDel) => void;
}) {
    const { t: tr } = useI18n();
    const ref = useRef<HTMLDivElement | null>(null);
    const [moveOpen, setMoveOpen] = useState(false);
    const [pos, setPos] = useState<{ left: number; top: number } | undefined>();

    useDismissible(true, onClose, { ref, escape: false });

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || typeof window === "undefined") return setPos({ left: menu.x, top: menu.y });
        const r = el.getBoundingClientRect();
        setPos({
            left: Math.max(8, Math.min(menu.x, (window.innerWidth || 1280) - r.width - 8)),
            top: Math.max(8, Math.min(menu.y, (window.innerHeight || 800) - r.height - 8)),
        });
    }, [menu, moveOpen]);

    useEffect(() => {
        ref.current
            ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
            ?.focus({ preventScroll: true });
    }, [menu]);

    const safe = (pr: Promise<unknown>) =>
        void (p.onSafe ? p.onSafe(pr) : pr.catch(() => undefined));
    const act = (fn: () => void) => () => {
        fn();
        onClose();
    };
    const item = (
        icon: ReactNode,
        label: string,
        fn: () => void,
        mod?: "danger" | "mono",
    ): MenuRow => [icon, tr(label), fn, mod];

    const renderRows = (rows: readonly (MenuRow | false | undefined)[]) =>
        rows
            .filter((x): x is MenuRow => Boolean(x))
            .map((r, i) =>
                r === "div" ? (
                    <div key={`d-${i}`} className="context-menu-divider" />
                ) : (
                    <button
                        key={r[1]}
                        type="button"
                        role="menuitem"
                        className={`context-menu-item${r[3] === "danger" ? " context-menu-item--danger" : ""}`}
                        onClick={act(r[2])}
                    >
                        {r[0]}
                        <span
                            className={r[3] === "mono" ? "mono" : undefined}
                            dir={r[3] === "mono" ? "ltr" : undefined}
                        >
                            {r[1]}
                        </span>
                    </button>
                ),
            );

    const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        const items = Array.from(
            ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
        );
        if (!items.length) return;
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        const idx =
            e.key === "ArrowDown"
                ? cur < 0
                    ? 0
                    : (cur + 1) % items.length
                : e.key === "ArrowUp"
                  ? cur < 0
                      ? items.length - 1
                      : (cur - 1 + items.length) % items.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? items.length - 1
                      : -1;
        if (idx >= 0) {
            e.preventDefault();
            items[idx]?.focus({ preventScroll: true });
        }
    };

    let body: ReactNode;
    if (menu.kind === "project") {
        const pr = menu.project;
        body = renderRows([
            item(<Ic.PlusIcon size={13} />, "New Session", () => p.onOpenNewThread(pr.id)),
            p.onOpenParallelModal &&
                item(<Ic.UsersIcon size={13} />, "Parallel multi-model…", () =>
                    p.onOpenParallelModal!(pr.id),
                ),
            item(<Ic.SettingsIcon size={13} />, "Project Settings…", () =>
                p.onOpenProjectSettings(pr.id),
            ),
            item(<Ic.CopyIcon size={13} />, "Copy Target Path", () =>
                copyClip(`${pr.target.instance}:${pr.target.path}`),
            ),
            "div",
            item(
                <Ic.TrashIcon size={13} />,
                "Delete Project",
                () => onPendingDel({ kind: "project", project: pr }),
                "danger",
            ),
        ]);
    } else {
        const t = menu.thread;
        const moveTargets = p.projects.filter((x) => x.id !== t.projectId);
        const isSnoozed = Boolean(t.snoozedUntil && Date.parse(t.snoozedUntil) > Date.now());
        const alive = t.lifecycle === "alive";
        const settled = t.lifecycle === "settled";
        const copyIcon = <Ic.CopyIcon size={13} />;
        body = (
            <>
                {renderRows([
                    item(
                        <Ic.PinIcon size={13} />,
                        t.pinned || p.pinnedThreadIds.has(t.id) ? "Unpin" : "Pin",
                        () => p.onTogglePinThread(t),
                    ),
                    Boolean(p.client) &&
                        item(
                            <Ic.MessageSquareIcon size={13} />,
                            t.unread ? "Mark Read" : "Mark Unread",
                            () =>
                                safe(p.client!.updateThread({ threadId: t.id, unread: !t.unread })),
                        ),
                    item(<Ic.PencilIcon size={13} />, "Rename…", () => onStartRename(t)),
                    Boolean(p.client) &&
                        item(<Ic.SparklesIcon size={13} />, "Regenerate Title", () =>
                            safe(p.client!.regenerateTitle(t.id)),
                        ),
                    p.onSettleThread &&
                        (settled || alive) &&
                        item(
                            settled ? <Ic.RotateCcwIcon size={13} /> : <Ic.CheckIcon size={13} />,
                            settled ? "Reopen" : "Settle",
                            () => p.onSettleThread!(t.id, settled),
                        ),
                    p.onSnoozeThread &&
                        alive &&
                        item(
                            <Ic.ClockIcon size={13} />,
                            isSnoozed ? "Wake from Snooze" : "Snooze (1h)",
                            () =>
                                p.onSnoozeThread!(
                                    t.id,
                                    isSnoozed
                                        ? null
                                        : new Date(Date.now() + 3_600_000).toISOString(),
                                ),
                        ),
                    p.onSnoozeThread &&
                        alive &&
                        !isSnoozed &&
                        item(<Ic.ClockIcon size={13} />, "Snooze (Tomorrow)", () =>
                            p.onSnoozeThread!(t.id, tomorrowIso()),
                        ),
                ])}
                {Boolean(p.client) && moveTargets.length > 0 && (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            aria-expanded={moveOpen}
                            className="context-menu-item context-menu-item--split"
                            onClick={() => setMoveOpen((v) => !v)}
                        >
                            <span className="context-menu-item-left">
                                <Ic.FolderIcon size={13} />
                                <span>{tr("Move to Project…")}</span>
                            </span>
                            <Ic.ChevronRightIcon
                                size={12}
                                className={`chevron-rot${moveOpen ? " chevron-rot--open" : ""}`}
                            />
                        </button>
                        {moveOpen && (
                            <div className="context-menu-submenu" role="menu">
                                {moveTargets.map((tp) => (
                                    <button
                                        key={tp.id}
                                        type="button"
                                        role="menuitem"
                                        className="context-menu-subitem"
                                        onClick={act(() =>
                                            safe(p.client!.moveThreadProject(t.id, tp.id)),
                                        )}
                                    >
                                        <Monogram name={tp.name} />
                                        <span>{tp.name}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </>
                )}
                {renderRows([
                    "div",
                    item(copyIcon, "Copy Path", () => copyClip(t.path), "mono"),
                    item(copyIcon, "Copy Link", () =>
                        p.onCopyThreadLink
                            ? p.onCopyThreadLink(t)
                            : copyClip(getThreadLink(t, p.projects)),
                    ),
                    item(copyIcon, "Copy Thread ID", () => copyClip(t.id)),
                    p.onCopyTranscriptPath &&
                        item(<Ic.FileIcon size={13} />, "Copy Transcript Path", () =>
                            p.onCopyTranscriptPath!(t),
                        ),
                    "div",
                    alive &&
                        item(<Ic.ArchiveIcon size={13} />, "Archive", () =>
                            p.onArchiveThread(t.id, true),
                        ),
                    t.lifecycle === "archived" &&
                        item(<Ic.RotateCcwIcon size={13} />, "Restore / Unarchive", () =>
                            p.onUnarchiveThread
                                ? p.onUnarchiveThread(t.id)
                                : p.onArchiveThread(t.id, false),
                        ),
                    item(
                        <Ic.TrashIcon size={13} />,
                        "Delete",
                        () =>
                            (p.confirmThreadDelete ?? true)
                                ? onPendingDel({ kind: "thread", thread: t })
                                : p.client && safe(p.client.deleteThread(t.id)),
                        "danger",
                    ),
                ])}
            </>
        );
    }

    return (
        <div
            ref={ref}
            className="context-menu"
            role="menu"
            style={{ left: pos?.left ?? menu.x, top: pos?.top ?? menu.y }}
            onKeyDown={onMenuKey}
        >
            {body}
        </div>
    );
}
