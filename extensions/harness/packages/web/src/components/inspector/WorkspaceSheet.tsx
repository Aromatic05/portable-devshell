import {
    selectSessionSheet,
    selectSessionWorkspace,
    selectThreadTimeline,
} from "@portable-devshell/harness-client-runtime";
import type {
    AssistantMessageItem,
    ListeningPortEntry,
} from "@portable-devshell/harness-contracts";
import {
    memo,
    useCallback,
    useEffect,
    useRef,
    useState,
    type FormEvent,
    type PointerEvent,
} from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { clamp } from "../../lib/format.js";
import s from "../../styles/Inspector.module.css";
import { Composer } from "../chat/Composer.js";
import { ThreadPane } from "../chat/ThreadPane.js";
import * as I from "../ui/Icons.js";
import { Btn, ConfirmButton, Dot, IconBtn, Tag } from "../ui/Primitives.js";
import { DiffPanel } from "./DiffPanel.js";
import { SubagentsPanel } from "./SubagentsPanel.js";
import { TasksPanel } from "./TasksPanel.js";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab.js";

type SheetMode = "diff" | "files" | "tasks" | "subagents" | "side-chat" | "browser";

const BASE_MODES = [
    ["diff", "Diff", I.FileDiffIcon],
    ["files", "Files", I.FileIcon],
    ["tasks", "Tasks", I.TerminalIcon],
    ["subagents", "Subagents", I.BotIcon],
    ["side-chat", "Side Chat", I.MessageSquareIcon],
] as const;

const BROWSER_MODE = ["browser", "Browser", I.GlobeIcon] as const;

function resolveSheetMode(kind: string | undefined): SheetMode {
    if (
        kind === "diff" ||
        kind === "files" ||
        kind === "tasks" ||
        kind === "subagents" ||
        kind === "side-chat" ||
        kind === "browser"
    ) {
        return kind;
    }
    return "diff";
}

function BrowserPanel({
    sessionId,
    threadId,
    visible,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible: boolean;
}) {
    const { client } = useHarness();
    const instance = useHarnessSelector((st) => {
        const sess = st.server.sessions[sessionId];
        return (sess ? st.server.projects[sess.projectId]?.instance : undefined) || "local";
    });
    const { t } = useI18n();
    const [inputUrl, setInputUrl] = useState("");
    const [activeUrl, setActiveUrl] = useState("");
    const [ports, setPorts] = useState<readonly ListeningPortEntry[]>([]);
    const mountedRef = useRef(true);
    useEffect(() => () => void (mountedRef.current = false), []);

    const openUrl = useCallback((raw: string) => {
        const url = raw.trim();
        setInputUrl(url);
        setActiveUrl(url);
    }, []);

    const loadPorts = useCallback(async () => {
        const next = await client.workspace
            .listPorts({ sessionId, ...(threadId ? { threadId } : {}) })
            .catch(() => []);
        if (mountedRef.current) setPorts(next);
    }, [client.workspace, sessionId, threadId]);

    useEffect(() => {
        if (visible) void loadPorts();
    }, [visible, loadPorts]);

    const onSubmit = (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        openUrl(inputUrl);
    };
    const hint = t(
        "Attach browser previews or inspect live dev servers exposed by your active DevShell workspace instance ({instance}).",
        { instance },
    );

    return (
        <section className={s.flexColFill} data-testid="sheet-browser-panel">
            <div className={s.panelHead}>
                <div className={s.rowLeft}>
                    <I.GlobeIcon size={13} />
                    <span className={s.title12}>{t("DevShell Browser Bridge")}</span>
                </div>
                <div className={s.inlineActions}>
                    <Btn size="xs" variant="ghost" onClick={() => void loadPorts()}>
                        {t("Sync Workspace State")}
                    </Btn>
                    <IconBtn label={t("Refresh")} onClick={() => void loadPorts()}>
                        <I.RefreshIcon size={12} />
                    </IconBtn>
                </div>
            </div>
            <form className={s.toolbar} onSubmit={onSubmit}>
                <input
                    type="url"
                    className={`h-input h-input-sm ${s.flex1}`}
                    placeholder="http://localhost:3000"
                    aria-label={t("Browser")}
                    value={inputUrl}
                    onChange={(e) => setInputUrl(e.target.value)}
                />
                <Btn type="submit" size="xs" variant="primary">
                    {t("Open")}
                </Btn>
                <Btn size="xs" variant="ghost" onClick={() => openUrl("")}>
                    {t("Clear")}
                </Btn>
            </form>
            <div className={s.subagentsChipBar}>
                <span className={s.muted11}>{t("Listening Ports")}</span>
                <div className={s.rowLeft}>
                    {ports.length === 0 ? (
                        <span className={s.muted11}>{t("No listening ports")}</span>
                    ) : (
                        ports.map((p) => (
                            <button
                                key={`${p.port}:${p.url}`}
                                type="button"
                                className={s.sidechatChip}
                                title={p.url}
                                onClick={() => openUrl(p.url)}
                            >
                                {p.process ? `:${p.port} ${p.process}` : `:${p.port}`}
                            </button>
                        ))
                    )}
                </div>
            </div>
            {activeUrl ? (
                <iframe
                    src={activeUrl}
                    className={s.browserFrame}
                    title={t("Browser")}
                    sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                />
            ) : (
                <div className={s.emptyPanelState}>{hint}</div>
            )}
        </section>
    );
}

function SheetSideChatPanel({
    sessionId,
    visible,
}: {
    readonly sessionId: string;
    readonly visible: boolean;
}) {
    const { client, notify } = useHarness();
    const { mainThreadId, sideThreads, active, lastAnsText } = useHarnessSelector(
        (st) => {
            const threads = Object.values(st.server.threads)
                .filter((th) => th.sessionId === sessionId && th.role === "sidechat")
                .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
            const selectedId = selectSessionSheet(st, sessionId).selectedSideChatId;
            const cur = threads.find((th) => th.id === selectedId) ?? threads.at(-1);
            const lastAns = cur
                ? [...selectThreadTimeline(st, cur.id).items]
                      .reverse()
                      .find(
                          (it): it is AssistantMessageItem =>
                              it.kind === "assistant_message" && Boolean(it.text.trim()),
                      )?.text
                : undefined;
            return {
                mainThreadId: st.server.sessions[sessionId]?.activeThreadId,
                sideThreads: threads,
                active: cur,
                lastAnsText: lastAns,
            };
        },
        (a, b) =>
            a.mainThreadId === b.mainThreadId &&
            a.active === b.active &&
            a.lastAnsText === b.lastAnsText &&
            a.sideThreads.length === b.sideThreads.length &&
            a.sideThreads.every((th, i) => th === b.sideThreads[i]),
    );
    const { t } = useI18n();
    const runAction = useRunAction();

    const createSide = useCallback(async (): Promise<string | undefined> => {
        const created = await runAction(() => client.sessions.createSideChat({ sessionId }));
        if (!created) return undefined;
        client.setSheetState(sessionId, { selectedSideChatId: created.id });
        return created.id;
    }, [client, runAction, sessionId]);

    const writeToMain = () => {
        if (!active || !lastAnsText || !mainThreadId) return;
        const prompt = `${t("From side chat ({label}):", { label: active.displayName || active.segment })}\n\n${lastAnsText}`;
        void runAction(
            () => client.threads.send({ threadId: mainThreadId, prompt }),
            t("Added to main chat"),
        );
    };
    const deleteSide = () => {
        if (!active) return;
        const rest = sideThreads.filter((th) => th.id !== active.id);
        void runAction(async () => {
            await client.sessions.deleteSideChat({ threadId: active.id });
            client.setSheetState(sessionId, { selectedSideChatId: rest.at(-1)?.id });
            if (!rest.length) notify(t("Deleted side chat"), "info");
        });
    };
    const openMain = () =>
        active && client.navigate({ view: "chat", sessionId, threadId: active.id });

    return (
        <section className={s.flexColFill} data-testid="sheet-sidechat-panel">
            <div className={s.sidechatHead}>
                <span className={s.sidechatTitle}>{t("Side Chat")}</span>
                <Btn
                    size="xs"
                    variant="secondary"
                    icon={<I.PlusIcon size={12} />}
                    onClick={() => void createSide()}
                >
                    {t("New Side Chat")}
                </Btn>
            </div>
            {active ? (
                <>
                    <div
                        className={s.subagentsChipBar}
                        role="tablist"
                        aria-label={t("Side threads")}
                    >
                        {sideThreads.map((th, i) => {
                            const cls = `${s.sidechatChip}${th.id === active.id ? ` ${s.sidechatChipActive}` : ""}`;
                            const pick = () =>
                                client.setSheetState(sessionId, { selectedSideChatId: th.id });
                            return (
                                <button
                                    key={th.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={th.id === active.id}
                                    className={cls}
                                    onClick={pick}
                                >
                                    <Dot status={th.status} />
                                    <span className={s.ellipsis}>
                                        {th.displayName || `${t("Side Chat")} #${i + 1}`}
                                    </span>
                                </button>
                            );
                        })}
                        <div className={s.inlineActions} style={{ marginLeft: "auto" }}>
                            <Btn
                                size="xs"
                                variant="primary"
                                disabled={!lastAnsText || !mainThreadId}
                                onClick={writeToMain}
                            >
                                {t("Write to Main")}
                            </Btn>
                            <IconBtn label={t("Open in main view")} onClick={openMain}>
                                <I.ArrowUpRightIcon size={12} />
                            </IconBtn>
                            <ConfirmButton
                                iconOnly
                                icon={<I.TrashIcon size={12} />}
                                ariaLabel={t("Delete")}
                                resetKey={active.id}
                                onConfirm={deleteSide}
                            />
                        </div>
                    </div>
                    <div className={s.flexColFill}>
                        <ThreadPane
                            key={active.id}
                            sessionId={sessionId}
                            threadId={active.id}
                            surface="sidechat"
                            paneId={`sheet-side:${active.id}`}
                            visible={visible}
                        />
                    </div>
                </>
            ) : (
                <>
                    <div className={s.sidechatStatusBar}>
                        {t("No side thread yet — send a prompt to start one.")}
                    </div>
                    <div className={s.sidechatEmpty}>
                        <I.MessageSquareIcon size={18} />
                        <span>
                            {t(
                                "Ask a quick side question, test an idea, or inspect code without interrupting your main thread.",
                            )}
                        </span>
                    </div>
                    <Composer
                        mode="thread"
                        sessionId={sessionId}
                        surface="sidechat"
                        compact
                        onCreateThread={createSide}
                        customPlaceholder={t("Ask a side question… (Enter to start side chat)")}
                    />
                </>
            )}
        </section>
    );
}

/** Multi-tab CSS keep-alive WorkspaceSheet (R25) with launcher hotkeys B/T/F/D/M/A/S and 0 local `useState`. */
export const WorkspaceSheet = memo(function WorkspaceSheet({
    sessionId,
    threadId,
}: {
    readonly sessionId?: string;
    readonly threadId?: string;
}) {
    const { client } = useHarness();
    const { sid, tid, sheet, diffCount } = useHarnessSelector(
        (st) => {
            const resolvedSid = sessionId ?? st.ui.route.sessionId;
            return {
                sid: resolvedSid,
                tid:
                    threadId ??
                    (resolvedSid ? st.server.sessions[resolvedSid]?.activeThreadId : undefined),
                sheet: resolvedSid ? selectSessionSheet(st, resolvedSid) : undefined,
                diffCount: resolvedSid
                    ? selectSessionWorkspace(st, resolvedSid).diff.files.length
                    : 0,
            };
        },
        (a, b) =>
            a.sid === b.sid &&
            a.tid === b.tid &&
            a.diffCount === b.diffCount &&
            a.sheet?.open === b.sheet?.open &&
            a.sheet?.wide === b.sheet?.wide &&
            a.sheet?.activeTabId === b.sheet?.activeTabId &&
            a.sheet?.tabs === b.sheet?.tabs,
    );
    const { t } = useI18n();
    const dragCleanRef = useRef<(() => void) | undefined>(undefined);
    useEffect(() => () => dragCleanRef.current?.(), []);

    const tabs = sheet?.tabs ?? [];
    const activeTabId = sheet?.activeTabId ?? tabs.at(-1)?.id;
    const activeTab = tabs.find((x) => x.id === activeTabId);
    const activeMode = resolveSheetMode(activeTab?.kind);
    const [mountedModes, setMountedModes] = useState<readonly SheetMode[]>(() => [activeMode]);
    const [hasPorts, setHasPorts] = useState(false);
    const [isNarrow, setIsNarrow] = useState(() =>
        typeof window !== "undefined" ? window.innerWidth <= 960 : false,
    );

    useEffect(() => {
        const mq = window.matchMedia("(max-width: 960px)");
        const sync = () => setIsNarrow(mq.matches);
        sync();
        mq.addEventListener("change", sync);
        return () => mq.removeEventListener("change", sync);
    }, []);

    useEffect(() => {
        setMountedModes([activeMode]);
    }, [sid]);

    useEffect(() => {
        setMountedModes((prev) => (prev.includes(activeMode) ? prev : [...prev, activeMode]));
    }, [activeMode]);

    useEffect(() => {
        if (!sid || !sheet?.open) return undefined;
        let alive = true;
        void client.workspace
            .listPorts({ sessionId: sid })
            .then((ports) => {
                if (alive) setHasPorts(Array.isArray(ports) && ports.length > 0);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [client.workspace, sheet?.open, sid]);

    if (!sid || !sheet) return null;

    const startDrag = (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        dragCleanRef.current?.();
        const onMove = (ev: globalThis.PointerEvent) =>
            client.setSheetState(sid, {
                widthPx: Math.round(
                    clamp(
                        window.innerWidth - ev.clientX,
                        300,
                        Math.min(820, window.innerWidth * 0.65),
                    ),
                ),
            });
        const clean = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", clean);
            window.removeEventListener("pointercancel", clean);
            dragCleanRef.current = undefined;
        };
        dragCleanRef.current = clean;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", clean, { once: true });
        window.addEventListener("pointercancel", clean, { once: true });
    };

    const renderPanel = (kind: SheetMode, visible: boolean) => {
        if (kind === "files") return <WorkspaceFilesTab sessionId={sid} threadId={tid} />;
        if (kind === "diff") return <DiffPanel sessionId={sid} threadId={tid} visible={visible} />;
        if (kind === "tasks")
            return <TasksPanel sessionId={sid} threadId={tid} visible={visible} />;
        if (kind === "subagents") return <SubagentsPanel sessionId={sid} visible={visible} />;
        if (kind === "browser")
            return <BrowserPanel sessionId={sid} threadId={tid} visible={visible} />;
        return <SheetSideChatPanel sessionId={sid} visible={visible} />;
    };

    const modes = hasPorts || activeMode === "browser" ? [...BASE_MODES, BROWSER_MODE] : BASE_MODES;
    const resetWidth = () => client.setSheetState(sid, { widthPx: 440, wide: false });
    const closeSheet = () => client.setSheetState(sid, { open: false });

    return (
        <aside className={s.sheet} aria-label={t("Workspace sheet")} data-testid="workspace-sheet">
            <header className={s.sheetHeader}>
                <div
                    role="separator"
                    aria-orientation="vertical"
                    title={t("Drag to resize · Double-click to reset")}
                    style={{ width: 6, alignSelf: "stretch", cursor: "col-resize", flexShrink: 0 }}
                    onPointerDown={startDrag}
                    onDoubleClick={resetWidth}
                />
                <div className={s.tabStrip} role="tablist" aria-label={t("Workspace tabs")}>
                    {modes.map(([kind, label, Icon]) => {
                        const active = kind === activeMode;
                        const cls = `${s.tabBtn}${active ? ` ${s.tabBtnActive}` : ""}`;
                        return (
                            <button
                                key={kind}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                className={cls}
                                data-testid={`sheet-mode-${kind}`}
                                onClick={() => client.openSheetPanel(sid, kind)}
                            >
                                <Icon size={12} />
                                <span>{t(label)}</span>
                                {kind === "diff" && diffCount > 0 && (
                                    <Tag variant="blue" mono>
                                        {diffCount}
                                    </Tag>
                                )}
                            </button>
                        );
                    })}
                </div>
                <div className={s.sheetHeaderActions}>
                    {!isNarrow && (
                        <IconBtn
                            label={t(sheet.wide ? "Restore sheet width" : "Expand sheet width")}
                            onClick={() => client.toggleSheetWide(sid)}
                        >
                            <I.MaximizeIcon size={13} />
                        </IconBtn>
                    )}
                    <IconBtn label={t("Close workspace sheet")} onClick={closeSheet}>
                        <I.XIcon size={14} />
                    </IconBtn>
                </div>
            </header>
            <div className={s.sheetBody}>
                {mountedModes.map((kind) => {
                    const vis = kind === activeMode;
                    return (
                        <div
                            key={kind}
                            className={`${s.panelHost}${vis ? "" : ` ${s.panelHidden}`}`}
                        >
                            {renderPanel(kind, vis)}
                        </div>
                    );
                })}
            </div>
        </aside>
    );
});
