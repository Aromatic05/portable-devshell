import {
    selectSessionSheet,
    selectSessionWorkspace,
    selectThreadTimeline,
    type WorkspacePanelKind,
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
import { clamp, normalizeInstances } from "../../lib/format.js";
import s from "../../styles/Inspector.module.css";
import { Composer } from "../chat/Composer.js";
import { ThreadPane } from "../chat/ThreadPane.js";
import * as I from "../ui/Icons.js";
import { Btn, ConfirmButton, Dot, IconBtn, Tag } from "../ui/Primitives.js";
import { DiffPanel } from "./DiffPanel.js";
import { EdgeTerminalTab } from "./EdgeTerminalTab.js";
import { SubagentsPanel } from "./SubagentsPanel.js";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab.js";

type ConcreteKind = Exclude<WorkspacePanelKind, "launcher">;

const PANELS = [
    ["browser", "B", "Browser", I.GlobeIcon],
    ["terminal", "T", "Terminal", I.TerminalIcon],
    ["files", "F", "Files", I.FileIcon],
    ["diff", "D", "Diff", I.FileDiffIcon],
    ["devices", "M", "Devices", I.SmartphoneIcon],
    ["subagents", "A", "Subagents", I.BotIcon],
    ["side-chat", "S", "Side Chat", I.MessageSquareIcon],
] as const;

const PANEL_MAP = Object.fromEntries(PANELS.map((p) => [p[0], p])) as Readonly<
    Record<ConcreteKind, (typeof PANELS)[number]>
>;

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

function DevicesPanel({ visible }: { readonly visible: boolean }) {
    const { client } = useHarness();
    const ok = useHarnessSelector((st) => st.server.connectionState === "connected");
    const { t } = useI18n();
    const [instances, setInstances] = useState<ReturnType<typeof normalizeInstances>>([]);
    const mountedRef = useRef(true);
    useEffect(() => () => void (mountedRef.current = false), []);

    const loadInstances = useCallback(async () => {
        const items = normalizeInstances(await client.workspace.listInstances().catch(() => []));
        if (mountedRef.current) setInstances(items);
    }, [client.workspace]);

    useEffect(() => {
        if (visible) void loadInstances();
    }, [visible, loadInstances]);

    return (
        <section className={s.flexColFill} data-testid="sheet-devices-panel">
            <div className={s.panelHead}>
                <div className={s.rowLeft}>
                    <I.SmartphoneIcon size={13} />
                    <span className={s.title12}>{t("DevShell Instances")}</span>
                </div>
                <IconBtn label={t("Refresh")} onClick={() => void loadInstances()}>
                    <I.RefreshIcon size={12} />
                </IconBtn>
            </div>
            <div className={s.scrollArea}>
                <div className={s.deviceRow}>
                    <span className={s.title12}>{t("DevShell Control IPC")}</span>
                    <Tag variant={ok ? "emerald" : "amber"}>{t(ok ? "Connected" : "Offline")}</Tag>
                </div>
                <div className={s.colGap4}>
                    {instances.length === 0 ? (
                        <div className={s.emptyPanelState}>
                            {t("No DevShell worker instances reported.")}
                        </div>
                    ) : (
                        instances.map((inst) => {
                            const meta = [inst.kind, inst.homeDirectory]
                                .filter(Boolean)
                                .join(" · ");
                            return (
                                <div key={inst.name} className={s.deviceRow}>
                                    <div className={s.colFlex1}>
                                        <span className={`${s.title12} ${s.mono} ${s.ellipsis}`}>
                                            {inst.name}
                                        </span>
                                        {meta && (
                                            <span
                                                className={`${s.muted105} ${s.mono} ${s.ellipsis}`}
                                            >
                                                {meta}
                                            </span>
                                        )}
                                    </div>
                                    <Tag variant={inst.ready ? "emerald" : "rose"}>
                                        {t(inst.ready ? "Ready" : "Offline")}
                                    </Tag>
                                </div>
                            );
                        })
                    )}
                </div>
            </div>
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
    const launcherOn = !activeTab || activeTab.kind === "launcher";

    useEffect(() => {
        if (!sid || !launcherOn) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
            const el = e.target as HTMLElement | null;
            if (el && (/^(?:INPUT|TEXTAREA|SELECT)$/u.test(el.tagName) || el.isContentEditable))
                return;
            const hit = PANELS.find((p) => p[1].toLowerCase() === e.key.toLowerCase());
            if (hit) {
                e.preventDefault();
                client.openSheetPanel(sid, hit[0]);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [client, launcherOn, sid]);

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

    const renderLauncher = () => (
        <div className={s.launcherWrap} data-testid="sheet-launcher">
            <h3 className={s.launcherTitle}>{t("Open Panel")}</h3>
            <div className={s.launcherList}>
                {PANELS.map(([kind, key, label, Icon]) => (
                    <button
                        key={kind}
                        type="button"
                        className={s.launcherItem}
                        data-testid={`sheet-launch-${kind}`}
                        onClick={() => client.openSheetPanel(sid, kind)}
                    >
                        <span className={s.launcherItemLeft}>
                            <Icon size={15} />
                            <span>{t(label)}</span>
                        </span>
                        <kbd className={s.launcherKbd}>{key}</kbd>
                    </button>
                ))}
            </div>
        </div>
    );

    const renderPanel = (kind: WorkspacePanelKind, visible: boolean) => {
        if (kind === "files") return <WorkspaceFilesTab sessionId={sid} threadId={tid} />;
        if (kind === "diff") return <DiffPanel sessionId={sid} threadId={tid} visible={visible} />;
        if (kind === "subagents") return <SubagentsPanel sessionId={sid} visible={visible} />;
        if (kind === "terminal")
            return <EdgeTerminalTab sessionId={sid} threadId={tid} visible={visible} />;
        if (kind === "browser")
            return <BrowserPanel sessionId={sid} threadId={tid} visible={visible} />;
        if (kind === "devices") return <DevicesPanel visible={visible} />;
        if (kind === "side-chat") return <SheetSideChatPanel sessionId={sid} visible={visible} />;
        return renderLauncher();
    };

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
                    {tabs.map((tab) => {
                        const active = tab.id === activeTabId;
                        const meta = tab.kind === "launcher" ? undefined : PANEL_MAP[tab.kind];
                        const Icon = meta ? meta[3] : I.PlusIcon;
                        const cls = `${s.tabBtn}${active ? ` ${s.tabBtnActive}` : ""}`;
                        const closeTab = (e: React.MouseEvent) => (
                            e.stopPropagation(),
                            client.closeSheetTab(sid, tab.id)
                        );
                        return (
                            <div
                                key={tab.id}
                                role="tab"
                                aria-selected={active}
                                className={cls}
                                onClick={() => client.selectSheetTab(sid, tab.id)}
                            >
                                <Icon size={12} />
                                <span>{t(meta ? meta[2] : "New Tab")}</span>
                                {tab.kind === "diff" && diffCount > 0 && (
                                    <Tag variant="blue" mono>
                                        {diffCount}
                                    </Tag>
                                )}
                                <button
                                    type="button"
                                    className={s.tabClose}
                                    aria-label={t("Close")}
                                    onClick={closeTab}
                                >
                                    <I.XIcon size={11} />
                                </button>
                            </div>
                        );
                    })}
                    <IconBtn
                        label={t("Open new panel tab")}
                        onClick={() => client.addLauncherTab(sid)}
                    >
                        <I.PlusIcon size={13} />
                    </IconBtn>
                </div>
                <div className={s.sheetHeaderActions}>
                    <IconBtn
                        label={t(sheet.wide ? "Restore sheet width" : "Expand sheet width")}
                        onClick={() => client.toggleSheetWide(sid)}
                    >
                        <I.MaximizeIcon size={13} />
                    </IconBtn>
                    <IconBtn label={t("Close workspace sheet")} onClick={closeSheet}>
                        <I.XIcon size={14} />
                    </IconBtn>
                </div>
            </header>
            <div className={s.sheetBody}>
                {tabs.length === 0
                    ? renderLauncher()
                    : tabs.map((tab) => {
                          const vis = tab.id === activeTabId;
                          return (
                              <div
                                  key={tab.id}
                                  className={`${s.panelHost}${vis ? "" : ` ${s.panelHidden}`}`}
                              >
                                  {renderPanel(tab.kind, vis)}
                              </div>
                          );
                      })}
            </div>
        </aside>
    );
});
