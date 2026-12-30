import {
    computeThreadElapsedMs,
    selectSessionSheet,
    selectSessionSubagents,
    type SubagentNode,
} from "@portable-devshell/harness-client-runtime";
import type { ThreadStatus } from "@portable-devshell/harness-contracts";
import { memo, useEffect, useMemo, useRef, type PointerEvent } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { clamp, flattenSubagentNodes, formatDurationMs } from "../../lib/format.js";
import styles from "../../styles/Inspector.module.css";
import { ThreadPane } from "../chat/ThreadPane.js";
import { ArrowUpRightIcon, BotIcon, ProviderGlyph, StopIcon } from "../ui/Icons.js";
import { Btn, Dot, IconBtn, Tag, type BadgeVariant } from "../ui/Primitives.js";

const SUBAGENT_STATUS_META: Readonly<Record<ThreadStatus, readonly [string, BadgeVariant]>> = {
    running: ["Running", "blue"],
    waiting: ["Waiting", "amber"],
    failed: ["Failed", "rose"],
    frozen: ["Frozen", "neutral"],
    terminated: ["Terminated", "neutral"],
    idle: ["Idle", "emerald"],
};

const canInteractSubagent = (n?: SubagentNode): boolean =>
    Boolean(
        n &&
        n.thread.status !== "frozen" &&
        n.thread.status !== "terminated" &&
        (n.backingKind === "owned" ||
            (n.thread.backing.kind === "projected" && n.thread.backing.capabilities.canInteract)),
    );

const canInterruptSubagent = (n?: SubagentNode): boolean =>
    Boolean(
        n &&
        n.thread.status === "running" &&
        (n.backingKind === "owned" ||
            (n.thread.backing.kind === "projected" && n.thread.backing.capabilities.canInterrupt)),
    );

/** Unified SubagentsPanel (`owned` & `projected`) with live timer, silence warning, clamped splitter, and embedded ThreadPane. */
export const SubagentsPanel = memo(function SubagentsPanel({
    sessionId,
    visible = true,
}: {
    readonly sessionId: string;
    readonly visible?: boolean;
}) {
    const { client } = useHarness();
    const slice = useHarnessSelector(
        (st) => {
            const selectedSubagentId = selectSessionSheet(st, sessionId).selectedSubagentId;
            const selItems = selectedSubagentId
                ? st.server.itemsByThread[selectedSubagentId]
                : undefined;
            return {
                state: st,
                threads: st.server.threads,
                drivers: st.server.drivers,
                selectedSubagentId,
                selectedLastItemAt: selItems?.items.at(-1)?.createdAt,
            };
        },
        (a, b) =>
            a.threads === b.threads &&
            a.drivers === b.drivers &&
            a.selectedSubagentId === b.selectedSubagentId &&
            a.selectedLastItemAt === b.selectedLastItemAt,
    );
    const { t } = useI18n();
    const runAction = useRunAction();

    const drawerRef = useRef<HTMLDivElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const listWrapRef = useRef<HTMLDivElement | null>(null);
    const chipsRef = useRef<HTMLDivElement | null>(null);
    const collapseBtnRef = useRef<HTMLButtonElement | null>(null);
    const silenceTagRef = useRef<HTMLSpanElement | null>(null);
    const dragCleanRef = useRef<(() => void) | undefined>(undefined);
    const collapsedRef = useRef(false);
    const listHeightRef = useRef<number | undefined>(undefined);
    const tRef = useRef(t);
    tRef.current = t;

    useEffect(() => () => dragCleanRef.current?.(), []);

    const nodes = useMemo(
        () => selectSessionSubagents(slice.state, sessionId),
        [slice.state, sessionId],
    );
    const platformNodes = useMemo(() => nodes.filter((n) => n.backingKind === "owned"), [nodes]);
    const nativeNodes = useMemo(() => nodes.filter((n) => n.backingKind === "projected"), [nodes]);
    const flatNodes = useMemo(
        () => [...flattenSubagentNodes(platformNodes), ...flattenSubagentNodes(nativeNodes)],
        [platformNodes, nativeNodes],
    );
    const hasRunning = useMemo(
        () => flatNodes.some((n) => n.thread.status === "running"),
        [flatNodes],
    );
    const selected =
        flatNodes.find((n) => n.thread.id === slice.selectedSubagentId) ?? flatNodes[0];

    const selectedLastActivityMs = useMemo(() => {
        if (!selected) return 0;
        const itemMs = slice.selectedLastItemAt ? Date.parse(slice.selectedLastItemAt) : 0;
        const updMs = Date.parse(selected.thread.updatedAt) || 0;
        return Math.max(Number.isFinite(itemMs) ? itemMs : 0, Number.isFinite(updMs) ? updMs : 0);
    }, [selected, slice.selectedLastItemAt]);

    const liveRef = useRef({ flatNodes, selected, selectedLastActivityMs });
    liveRef.current = { flatNodes, selected, selectedLastActivityMs };

    useEffect(() => {
        const syncTimers = () => {
            const now = Date.now();
            const {
                flatNodes: list,
                selected: sel,
                selectedLastActivityMs: lastMs,
            } = liveRef.current;
            const root = drawerRef.current;
            if (root) {
                const byId = new Map(list.map((n) => [n.thread.id, n.thread]));
                root.querySelectorAll<HTMLElement>("[data-subagent-timer]").forEach((el) => {
                    const th = byId.get(el.dataset.subagentTimer ?? "");
                    if (th) el.textContent = formatDurationMs(computeThreadElapsedMs(th, now));
                });
            }
            const tag = silenceTagRef.current;
            if (tag) {
                const sec =
                    sel && sel.thread.status === "running" && lastMs > 0
                        ? Math.floor((now - lastMs) / 1000)
                        : 0;
                tag.hidden = sec <= 45;
                if (sec > 45) tag.textContent = tRef.current("No output for {sec}s", { sec });
            }
        };
        syncTimers();
        if (!hasRunning || !visible) return undefined;
        const timer = window.setInterval(syncTimers, 1000);
        return () => window.clearInterval(timer);
    }, [hasRunning, visible, selected?.thread.id, selectedLastActivityMs]);

    const toggleCollapsed = () => {
        collapsedRef.current = !collapsedRef.current;
        const collapsed = collapsedRef.current;
        if (chipsRef.current) chipsRef.current.style.display = collapsed ? "" : "none";
        if (listWrapRef.current) listWrapRef.current.style.display = collapsed ? "none" : "";
        if (collapseBtnRef.current) {
            collapseBtnRef.current.setAttribute("aria-expanded", String(!collapsed));
            const label = collapseBtnRef.current.querySelector("span");
            if (label) label.textContent = t(collapsed ? "Expand list" : "Collapse list");
        }
    };

    const startSplitDrag = (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        dragCleanRef.current?.();
        const startY = e.clientY;
        const startH = listHeightRef.current ?? listRef.current?.offsetHeight ?? 150;
        const maxH = Math.min(380, Math.max(160, (drawerRef.current?.clientHeight ?? 600) * 0.62));
        const onMove = (ev: globalThis.PointerEvent) => {
            const h = Math.round(clamp(startH + (ev.clientY - startY), 80, maxH));
            listHeightRef.current = h;
            if (listRef.current) {
                listRef.current.style.height = `${h}px`;
                listRef.current.style.maxHeight = "none";
            }
        };
        const cleanup = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", cleanup);
            window.removeEventListener("pointercancel", cleanup);
            dragCleanRef.current = undefined;
        };
        dragCleanRef.current = cleanup;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", cleanup, { once: true });
        window.addEventListener("pointercancel", cleanup, { once: true });
    };

    const selectNode = (node: SubagentNode) => {
        client.setSheetState(sessionId, { selectedSubagentId: node.thread.id });
        if (node.backingKind === "projected") {
            void client.threads
                .readSubagentTranscript({ threadId: node.thread.id })
                .catch(() => {});
        } else if (!client.store.getState().server.itemsByThread[node.thread.id]) {
            void client.loadThreadTranscript(node.thread.id).catch(() => {});
        }
    };

    const openMain = (threadId: string) => client.navigate({ view: "chat", sessionId, threadId });
    const stopNode = (threadId: string) =>
        void runAction(() => client.threads.interruptSubagent({ threadId }));

    const renderNode = (node: SubagentNode) => {
        const { thread, path, backingKind, elapsedMs, depth, children } = node;
        const [statusKey, statusVariant] =
            SUBAGENT_STATUS_META[thread.status] ?? SUBAGENT_STATUS_META.idle;
        const isSel = selected?.thread.id === thread.id;
        return (
            <div
                key={thread.id}
                className={styles.colGap4}
                style={depth > 0 ? { marginLeft: Math.min(depth, 4) * 12 } : undefined}
            >
                <div
                    className={`${styles.subagentRow}${isSel ? ` ${styles.subagentRowActive}` : ""}`}
                    data-testid={
                        backingKind === "projected" ? "sheet-native-subagent-row" : undefined
                    }
                >
                    <button
                        type="button"
                        className={styles.subagentBtn}
                        onClick={() => selectNode(node)}
                    >
                        <div className={styles.colFlex1}>
                            <div className={styles.rowLeft}>
                                <Dot status={thread.status} />
                                {backingKind === "projected" ? (
                                    <BotIcon size={12} />
                                ) : (
                                    <ProviderGlyph
                                        driver={thread.driverKind}
                                        driverConfig={slice.drivers[thread.driverInstanceId]}
                                        size={12}
                                    />
                                )}
                                <span
                                    className={`${styles.title12} ${styles.flex1} ${styles.ellipsis}`}
                                    title={path}
                                >
                                    {thread.displayName || thread.segment}
                                </span>
                                <Tag variant={statusVariant} mono>
                                    {t(statusKey)}
                                </Tag>
                            </div>
                            <div className={styles.metaLine}>
                                <span
                                    className={styles.tabularNums}
                                    data-subagent-timer={thread.id}
                                >
                                    {formatDurationMs(elapsedMs)}
                                </span>
                                {thread.activeTool && (
                                    <Tag variant="blue" mono>
                                        {thread.activeTool}
                                    </Tag>
                                )}
                                {thread.model && <span>{thread.model}</span>}
                            </div>
                        </div>
                    </button>
                    <div className={styles.inlineActions}>
                        <IconBtn label={t("Open in main view")} onClick={() => openMain(thread.id)}>
                            <ArrowUpRightIcon size={12} />
                        </IconBtn>
                        {canInterruptSubagent(node) && (
                            <IconBtn label={t("Interrupt")} onClick={() => stopNode(thread.id)}>
                                <StopIcon size={11} />
                            </IconBtn>
                        )}
                    </div>
                </div>
                {children.map(renderNode)}
            </div>
        );
    };

    const selCanInteract = canInteractSubagent(selected);
    const selCanInterrupt = canInterruptSubagent(selected);

    return (
        <div ref={drawerRef} className={styles.subagentsDrawer} data-testid="sheet-subagents-panel">
            <div className={styles.panelHead}>
                <span className={styles.sectionSubhead}>
                    {t("Subagents ({count})", { count: flatNodes.length })}
                </span>
                {flatNodes.length > 0 && (
                    <button
                        ref={collapseBtnRef}
                        type="button"
                        className="h-btn h-btn-ghost h-btn-xs"
                        aria-expanded={!collapsedRef.current}
                        onClick={toggleCollapsed}
                    >
                        <span>{t(collapsedRef.current ? "Expand list" : "Collapse list")}</span>
                    </button>
                )}
            </div>

            {flatNodes.length === 0 ? (
                <div className={styles.emptyPanelState}>
                    <BotIcon size={18} />
                    <div>{t("No active or recent subagents in this session.")}</div>
                </div>
            ) : (
                <>
                    <div
                        ref={chipsRef}
                        className={styles.subagentsChipBar}
                        style={collapsedRef.current ? undefined : { display: "none" }}
                    >
                        {flatNodes.map((n) => (
                            <button
                                key={n.thread.id}
                                type="button"
                                className={`${styles.sidechatChip}${selected?.thread.id === n.thread.id ? ` ${styles.sidechatChipActive}` : ""}`}
                                onClick={() => selectNode(n)}
                            >
                                <Dot status={n.thread.status} />
                                <span className={styles.ellipsis}>
                                    {n.thread.displayName || n.thread.segment}
                                </span>
                            </button>
                        ))}
                    </div>

                    <div
                        ref={listWrapRef}
                        style={collapsedRef.current ? { display: "none" } : undefined}
                    >
                        <div
                            ref={listRef}
                            className={`${styles.colGap4} ${styles.subagentsCardList}`}
                            style={
                                listHeightRef.current !== undefined
                                    ? { height: listHeightRef.current }
                                    : { maxHeight: "220px" }
                            }
                        >
                            {platformNodes.map(renderNode)}
                            {nativeNodes.length > 0 && (
                                <div
                                    className={styles.colGap4}
                                    data-testid="sheet-native-subagents"
                                >
                                    <div className={styles.sectionSubhead}>
                                        {t("Native Subagents")} ({nativeNodes.length})
                                    </div>
                                    {nativeNodes.map(renderNode)}
                                </div>
                            )}
                        </div>
                        <div
                            className={styles.subagentsDivider}
                            role="separator"
                            aria-orientation="horizontal"
                            title={t("Drag to resize")}
                            onPointerDown={startSplitDrag}
                        />
                    </div>

                    {selected && (
                        <div className={styles.subagentsViewer}>
                            <div className={`${styles.rowBetween} ${styles.panelHead}`}>
                                <div className={styles.colFlex1}>
                                    <span className={`${styles.title12} ${styles.ellipsis}`}>
                                        {selected.thread.displayName || selected.thread.segment}
                                    </span>
                                    <span
                                        className={`${styles.mono} ${styles.muted105} ${styles.ellipsis}`}
                                        title={selected.path}
                                    >
                                        {selected.path}
                                    </span>
                                </div>
                                <div className={styles.inlineActions}>
                                    {selected.thread.activeTool && (
                                        <Tag variant="blue" mono>
                                            {selected.thread.activeTool}
                                        </Tag>
                                    )}
                                    <span
                                        ref={silenceTagRef}
                                        className="h-badge h-badge-amber h-mono"
                                        hidden
                                    />
                                    {selCanInterrupt && !selCanInteract && (
                                        <Btn
                                            size="xs"
                                            variant="danger"
                                            icon={<StopIcon size={10} />}
                                            onClick={() => stopNode(selected.thread.id)}
                                        >
                                            {t("Interrupt")}
                                        </Btn>
                                    )}
                                    <Btn
                                        size="xs"
                                        variant="ghost"
                                        icon={<ArrowUpRightIcon size={11} />}
                                        onClick={() => openMain(selected.thread.id)}
                                    >
                                        {t("Open in main view")}
                                    </Btn>
                                </div>
                            </div>
                            <div className={styles.flexColFill}>
                                <ThreadPane
                                    key={selected.thread.id}
                                    sessionId={sessionId}
                                    threadId={selected.thread.id}
                                    surface="subagent"
                                    paneId={`sheet-sub:${selected.thread.id}`}
                                    visible={visible}
                                    hideComposer={!selCanInteract}
                                />
                            </div>
                        </div>
                    )}
                </>
            )}
        </div>
    );
});
