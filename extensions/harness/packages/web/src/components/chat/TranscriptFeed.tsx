import {
    selectFindQuery,
    selectOptimisticMessages,
    selectPendingInteractionsForThread,
    selectPendingSteers,
    selectSessionSubagents,
    selectSessionTimeline,
    selectThreadTimeline,
    type TimelineTurnSegment,
} from "@portable-devshell/harness-client-runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useHarness, useHarnessState, useI18n } from "../../context/HarnessContext.js";
import {
    classifySemanticTool,
    compactPreview,
    extractToolArgPreview,
    formatDriverLabel,
    stripToolPrefix,
    summarizeToolGroupSemantic,
} from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import {
    ArrowDownIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    MessageSquareIcon,
    QuoteIcon,
    SparklesIcon,
} from "../ui/Icons.js";
import { HandoffInlineBar } from "./HandoffInlineBar.js";
import { InteractionBar } from "./InteractionBar.js";
import { SemanticToolCallView } from "./SemanticToolCallView.js";
import { StepItemView } from "./StepItemView.js";
import { TranscriptWaitingBar } from "./TranscriptWaitingBar.js";
import { TurnMinimap, type TurnMinimapEntry } from "./TurnMinimap.js";
import { formatPreReplyPhaseLabel, TurnProcessGroup } from "./TurnProcessGroup.js";

const VISIBLE_RECENT_TURNS = 4;

export interface TranscriptFeedProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly surface?: "main" | "sidechat" | "subagent";
    readonly paneId?: string;
    readonly visible?: boolean;
    readonly singleThreadOnly?: boolean;
    readonly hideInlineInteractions?: boolean;
    readonly scrollContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
    readonly onAskInSideChat?: (text: string) => void;
    readonly onOpenSubagents?: (subagentId?: string) => void;
}

interface FeedUiState {
    readonly showScrollBottom: boolean;
    readonly selection: {
        readonly text: string;
        readonly top: number;
        readonly left: number;
    } | null;
    readonly expandedIds: readonly string[];
    readonly activeSegmentId?: string;
    readonly loadingOlder?: boolean;
}

function summarizeSegmentAssistant(seg: TimelineTurnSegment, locale: "zh" | "en"): string {
    for (let i = seg.blocks.length - 1; i >= 0; i -= 1) {
        const b = seg.blocks[i]!;
        if (b.kind === "item" && b.item.kind === "assistant_message" && b.item.text.trim())
            return compactPreview(b.item.text, 160);
    }
    const calls = seg.blocks.flatMap((b) =>
        b.kind === "single_tool"
            ? [b.call]
            : b.kind === "process_group"
              ? b.steps.flatMap((s) => (s.kind === "tool" ? [s.call] : []))
              : [],
    );
    return calls.length ? compactPreview(summarizeToolGroupSemantic(calls, locale), 160) : "";
}

export function TranscriptFeed({
    sessionId,
    threadId,
    surface,
    paneId,
    visible = true,
    singleThreadOnly = false,
    hideInlineInteractions = false,
    scrollContainerRef,
    onAskInSideChat,
    onOpenSubagents,
}: TranscriptFeedProps) {
    const { client } = useHarness();
    const state = useHarnessState();
    const { locale, t } = useI18n();

    const effectiveSurface = surface ?? (singleThreadOnly ? "subagent" : "main");
    const effectivePaneId =
        paneId ?? (effectiveSurface === "main" ? "main" : `${effectiveSurface}:${threadId}`);
    const useMultiEraTimeline = effectiveSurface === "main" && !singleThreadOnly;

    const wrapRef = useRef<HTMLDivElement | null>(null);
    const localScrollRef = useRef<HTMLDivElement | null>(null);
    const scrollRef = scrollContainerRef ?? localScrollRef;
    const innerRef = useRef<HTMLDivElement | null>(null);
    const loadBtnRef = useRef<HTMLButtonElement | null>(null);
    const stickToBottomRef = useRef(true);
    const loadingMoreRef = useRef(false);

    // Single merged UI-only state (0 business data): scroll pill + text selection + expanded old turns
    const [feedUi, setFeedUi] = useState<FeedUiState>({
        showScrollBottom: false,
        selection: null,
        expandedIds: [],
    });

    const thread = state.server.threads[threadId];
    const session = state.server.sessions[sessionId];
    const project = session ? state.server.projects[session.projectId] : undefined;
    const findQuery = selectFindQuery(state, effectivePaneId);

    useEffect(() => {
        if (!threadId) return undefined;
        client.subscribeThread(threadId);
        if (!state.server.itemsByThread[threadId])
            void client.loadThreadTranscript(threadId).catch(() => {});
        return () => client.unsubscribeThread(threadId);
    }, [client, threadId]);

    const isProjected = thread?.backing.kind === "projected";
    const projectedRevision = isProjected ? thread.revision : undefined;
    const projectedRunning = isProjected && thread.status === "running";

    useEffect(() => {
        if (!isProjected || !visible || !threadId) return undefined;
        void client.loadThreadTranscript(threadId).catch(() => {});
        return undefined;
    }, [client, isProjected, visible, threadId, projectedRevision]);

    useEffect(() => {
        if (!projectedRunning || !visible || !threadId) return undefined;
        const timer = window.setInterval(
            () => void client.loadThreadTranscript(threadId).catch(() => {}),
            1500,
        );
        return () => window.clearInterval(timer);
    }, [client, projectedRunning, visible, threadId]);

    const timeline = useMemo(
        () =>
            useMultiEraTimeline
                ? selectSessionTimeline(state, sessionId)
                : selectThreadTimeline(state, threadId),
        [useMultiEraTimeline, state, sessionId, threadId],
    );
    const subagents = useMemo(
        () => (effectiveSurface === "main" ? selectSessionSubagents(state, sessionId) : []),
        [effectiveSurface, state, sessionId],
    );
    const pendingInteractions = useMemo(
        () => (hideInlineInteractions ? [] : selectPendingInteractionsForThread(state, threadId)),
        [hideInlineInteractions, state, threadId],
    );
    const optimistic = selectOptimisticMessages(state, threadId);
    const pendingSteers = selectPendingSteers(state, threadId);
    const turnSegCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const seg of timeline.segments) {
            if (seg.turnId) counts.set(seg.turnId, (counts.get(seg.turnId) ?? 0) + 1);
        }
        return counts;
    }, [timeline.segments]);

    useEffect(() => {
        stickToBottomRef.current = true;
        setFeedUi({ showScrollBottom: false, selection: null, expandedIds: [] });
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [threadId, scrollRef]);

    useEffect(() => {
        const inner = innerRef.current;
        const scrollEl = scrollRef.current;
        if (!inner || !scrollEl || typeof ResizeObserver === "undefined") return undefined;
        const ro = new ResizeObserver(() => {
            if (stickToBottomRef.current && !findQuery) scrollEl.scrollTop = scrollEl.scrollHeight;
        });
        ro.observe(inner);
        return () => ro.disconnect();
    }, [findQuery, scrollRef, threadId]);

    useEffect(() => {
        const el = scrollRef.current;
        if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    }, [
        timeline.items.length,
        optimistic.length,
        pendingSteers.length,
        pendingInteractions.length,
        scrollRef,
    ]);

    const handleLoadMore = useCallback(async () => {
        if (loadingMoreRef.current) return;
        const targetEra =
            timeline.oldestSeq === undefined && useMultiEraTimeline
                ? timeline.unloadedEraThreadIds.at(-1)
                : undefined;
        const targetThreadId = targetEra ?? timeline.oldestThreadId;
        if (!targetThreadId) return;

        loadingMoreRef.current = true;
        setFeedUi((p) => (p.loadingOlder ? p : { ...p, loadingOlder: true }));
        const btn = loadBtnRef.current;
        if (btn) {
            btn.disabled = true;
            btn.textContent = "…";
        }
        const el = scrollRef.current;
        const prevHeight = el ? el.scrollHeight : 0;
        const prevTop = el ? el.scrollTop : 0;

        try {
            await client.loadThreadTranscript(
                targetThreadId,
                targetEra === undefined && timeline.oldestSeq !== undefined
                    ? { beforeSeq: timeline.oldestSeq }
                    : {},
            );
            if (el) {
                window.requestAnimationFrame(() => {
                    const delta = el.scrollHeight - prevHeight;
                    if (delta > 0) el.scrollTop = prevTop + delta;
                });
            }
        } catch {
            // Silently ignore transient fetch errors
        } finally {
            loadingMoreRef.current = false;
            setFeedUi((p) => (p.loadingOlder ? { ...p, loadingOlder: false } : p));
            if (btn && btn.isConnected) {
                btn.disabled = false;
                btn.textContent = t("Load earlier messages");
            }
        }
    }, [
        client,
        scrollRef,
        t,
        timeline.oldestSeq,
        timeline.oldestThreadId,
        timeline.unloadedEraThreadIds,
        useMultiEraTimeline,
    ]);

    const handleScroll = () => {
        const el = scrollRef.current;
        if (!el) return;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
        stickToBottomRef.current = atBottom;
        const shouldShowPill = !atBottom && el.scrollHeight > el.clientHeight + 120;
        let nextActiveId: string | undefined;
        if (effectiveSurface === "main") {
            const segEls = innerRef.current?.querySelectorAll<HTMLElement>("[data-segment-id]");
            if (segEls && segEls.length > 0) {
                const elRect = el.getBoundingClientRect();
                const anchorY = elRect.top + Math.min(140, elRect.height * 0.35);
                let bestDist = Number.POSITIVE_INFINITY;
                for (const node of segEls) {
                    const r = node.getBoundingClientRect();
                    const dist =
                        r.top <= anchorY && r.bottom >= anchorY ? 0 : Math.abs(r.top - anchorY);
                    if (dist < bestDist) {
                        bestDist = dist;
                        nextActiveId = node.dataset.segmentId;
                        if (dist === 0) break;
                    }
                }
            }
        }
        setFeedUi((prev) => {
            const activeChanged =
                nextActiveId !== undefined && nextActiveId !== prev.activeSegmentId;
            if (prev.showScrollBottom === shouldShowPill && !prev.selection && !activeChanged) {
                return prev;
            }
            return {
                ...prev,
                showScrollBottom: shouldShowPill,
                selection: null,
                ...(activeChanged ? { activeSegmentId: nextActiveId } : {}),
            };
        });
        if (el.scrollTop < 120 && timeline.hasMore && !loadingMoreRef.current)
            void handleLoadMore();
    };

    const handleMouseUp = () => {
        if (effectiveSurface !== "main") return;
        const winSel = window.getSelection();
        const wrap = wrapRef.current;
        const inner = innerRef.current;
        if (!winSel || winSel.isCollapsed || !wrap || !inner) {
            setFeedUi((p) => (p.selection ? { ...p, selection: null } : p));
            return;
        }
        const text = winSel.toString().trim();
        if (
            text.length < 2 ||
            !inner.contains(winSel.anchorNode) ||
            !inner.contains(winSel.focusNode)
        ) {
            setFeedUi((p) => (p.selection ? { ...p, selection: null } : p));
            return;
        }
        const rect = winSel.getRangeAt(0).getBoundingClientRect();
        const wrapRect = wrap.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
            setFeedUi((p) => (p.selection ? { ...p, selection: null } : p));
            return;
        }
        setFeedUi((p) => ({
            ...p,
            selection: {
                text: text.slice(0, 600),
                top: Math.max(8, rect.top - wrapRect.top - 38),
                left: Math.min(
                    Math.max(12, rect.left - wrapRect.left + rect.width / 2 - 92),
                    Math.max(12, wrapRect.width - 210),
                ),
            },
        }));
    };

    // Old-turns auto-collapse (main surface, > 4 turns, no active Find query)
    const expandedSet = useMemo(() => new Set(feedUi.expandedIds), [feedUi.expandedIds]);
    const collapsibleCount =
        effectiveSurface === "main" &&
        !findQuery?.trim() &&
        timeline.segments.length > VISIBLE_RECENT_TURNS
            ? timeline.segments.length - VISIBLE_RECENT_TURNS
            : 0;
    const collapsedOlderIds = useMemo(() => {
        if (collapsibleCount <= 0) return [] as string[];
        return timeline.segments
            .slice(0, collapsibleCount)
            .map((seg) => seg.id)
            .filter((id) => !expandedSet.has(id));
    }, [collapsibleCount, timeline.segments, expandedSet]);
    const collapsedSet = useMemo(() => new Set(collapsedOlderIds), [collapsedOlderIds]);
    const minimapEntries = useMemo<readonly TurnMinimapEntry[]>(
        () =>
            effectiveSurface === "main"
                ? timeline.segments.slice(-40).map((seg) => ({
                      id: seg.id,
                      userPrompt: compactPreview(seg.userMessage?.text ?? "", 120),
                      assistantPreview: summarizeSegmentAssistant(seg, locale),
                      collapsed: collapsedSet.has(seg.id),
                  }))
                : [],
        [effectiveSurface, timeline.segments, locale, collapsedSet],
    );
    const expandSegmentIds = (ids: readonly string[]) =>
        setFeedUi((p) => ({ ...p, expandedIds: Array.from(new Set([...p.expandedIds, ...ids])) }));

    const hasLoadedItems = Boolean(state.server.itemsByThread[threadId]);
    const isLoadingTranscript =
        !hasLoadedItems && optimistic.length === 0 && timeline.segments.length === 0;
    const isEmpty =
        hasLoadedItems &&
        timeline.segments.length === 0 &&
        optimistic.length === 0 &&
        !timeline.hasMore;

    const driverInstance = thread ? state.server.drivers[thread.driverInstanceId] : undefined;
    const driverLabel =
        driverInstance?.name?.trim() || (thread ? formatDriverLabel(thread.driverKind) : undefined);
    const phaseLabel = formatPreReplyPhaseLabel(timeline.startupPhase?.phase, driverLabel, t);
    const phaseDetail = [driverLabel, thread?.model].filter(Boolean).join(" · ") || undefined;

    const activeTaskLabel = useMemo(() => {
        const last = timeline.segments.at(-1);
        if (!last) return undefined;
        for (let i = last.blocks.length - 1; i >= 0; i -= 1) {
            const b = last.blocks[i]!;
            const calls =
                b.kind === "single_tool"
                    ? [b.call]
                    : b.kind === "process_group"
                      ? b.steps.flatMap((s) => (s.kind === "tool" ? [s.call] : []))
                      : [];
            for (let j = calls.length - 1; j >= 0; j -= 1) {
                const c = calls[j]!;
                if (c.status === "running" && classifySemanticTool(c.toolName) === "event_wait") {
                    return (
                        extractToolArgPreview(c.toolName, c.input) || stripToolPrefix(c.toolName)
                    );
                }
            }
        }
        return undefined;
    }, [timeline.segments]);

    const isThreadRunning = thread?.status === "running";
    const lastSeg = timeline.segments.at(-1);
    const hasNewPendingTurn =
        optimistic.length > 0 ||
        (Boolean(timeline.startupPhase) && timeline.startupPhase?.turnId !== lastSeg?.turnId);

    return (
        <div
            ref={wrapRef}
            className={styles.feedWrap}
            onMouseUp={handleMouseUp}
            onMouseDown={(e) => {
                if (
                    feedUi.selection &&
                    !(e.target as HTMLElement | null)?.closest("[data-selection-toolbar]")
                ) {
                    setFeedUi((p) => ({ ...p, selection: null }));
                }
            }}
        >
            <div
                ref={scrollRef}
                className={
                    effectiveSurface === "main"
                        ? styles.feedScroll
                        : `${styles.feedScroll} ${styles.feedScrollCompact}`
                }
                aria-label={t("Conversation transcript")}
                onScroll={handleScroll}
            >
                <div ref={innerRef} className={styles.feedInner}>
                    {timeline.hasMore && (
                        <div className={styles.loadOlderBar}>
                            <button
                                ref={loadBtnRef}
                                type="button"
                                className={styles.loadMoreBtn}
                                onClick={() => void handleLoadMore()}
                            >
                                {t("Load earlier messages")}
                            </button>
                        </div>
                    )}

                    {collapsedOlderIds.length > 0 && (
                        <div className={styles.collapsedTurnsBar}>
                            <button
                                type="button"
                                className={styles.collapsedTurnsExpandAll}
                                data-testid="expand-all-earlier-turns"
                                onClick={() => expandSegmentIds(collapsedOlderIds)}
                            >
                                <ChevronDownIcon size={12} />
                                <span>
                                    {locale === "zh"
                                        ? `展开全部较早的 ${collapsedOlderIds.length} 轮对话`
                                        : `Expand all ${collapsedOlderIds.length} earlier turns`}
                                </span>
                            </button>
                        </div>
                    )}

                    {isLoadingTranscript && (
                        <div
                            className={styles.transcriptLoading}
                            aria-label={t("Loading...")}
                            data-testid="transcript-loading"
                        >
                            <span
                                className={`${styles.transcriptSkeletonLine} ${styles.transcriptSkeletonShort}`}
                            />
                            <span
                                className={`${styles.transcriptSkeletonLine} ${styles.transcriptSkeletonLong}`}
                            />
                            <span
                                className={`${styles.transcriptSkeletonLine} ${styles.transcriptSkeletonMed}`}
                            />
                        </div>
                    )}

                    {isEmpty && (
                        <div className={styles.transcriptEmpty}>
                            {effectiveSurface === "sidechat" ? (
                                <p className={styles.transcriptEmptyHint}>
                                    {t(
                                        "Ask a quick side question, test an idea, or inspect code without interrupting your main thread.",
                                    )}
                                </p>
                            ) : effectiveSurface === "subagent" ? (
                                <p className={styles.transcriptEmptyHint}>
                                    {thread?.status === "running"
                                        ? t("Running...")
                                        : thread?.displayName || thread?.segment || t("Subagents")}
                                </p>
                            ) : (
                                <>
                                    <h3 className={styles.transcriptEmptyTitle}>
                                        {project?.name
                                            ? t("What would you like to build in {name}?", {
                                                  name: project.name,
                                              })
                                            : t("What would you like to build?")}
                                    </h3>
                                    {project?.path && (
                                        <span className={styles.transcriptEmptyPath}>
                                            {project.path}
                                        </span>
                                    )}
                                </>
                            )}
                        </div>
                    )}

                    {timeline.segments.map((seg, segIdx) => {
                        if (collapsedSet.has(seg.id)) {
                            const promptText = seg.userMessage?.text
                                ? compactPreview(seg.userMessage.text, 90)
                                : locale === "zh"
                                  ? "较早消息"
                                  : "Earlier messages";
                            const assistantPreview = summarizeSegmentAssistant(seg, locale);
                            return (
                                <div
                                    key={seg.id}
                                    data-segment-id={seg.id}
                                    data-testid={`collapsed-turn-${seg.id}`}
                                >
                                    <button
                                        type="button"
                                        className={styles.collapsedTurnBtn}
                                        aria-expanded={false}
                                        onClick={() => expandSegmentIds([seg.id])}
                                    >
                                        <ChevronRightIcon
                                            size={12}
                                            className={styles.collapsedTurnChev}
                                        />
                                        <span className={styles.collapsedTurnPrompt} dir="auto">
                                            {promptText}
                                        </span>
                                        {assistantPreview && (
                                            <span
                                                className={styles.collapsedTurnPreview}
                                                dir="auto"
                                            >
                                                {assistantPreview}
                                            </span>
                                        )}
                                        <span className={styles.collapsedTurnCta}>
                                            {locale === "zh" ? "展开此轮" : "Expand turn"}
                                        </span>
                                    </button>
                                </div>
                            );
                        }

                        let lastAssistantBlockIdx = -1;
                        let hasAssistantReply = false;
                        let hasErrorItem = false;
                        seg.blocks.forEach((b, idx) => {
                            if (b.kind === "item") {
                                if (b.item.kind === "assistant_message") {
                                    lastAssistantBlockIdx = idx;
                                    if (b.item.text.trim()) hasAssistantReply = true;
                                } else if (b.item.kind === "ui_render") {
                                    hasAssistantReply = true;
                                } else if (b.item.kind === "error") {
                                    hasErrorItem = true;
                                }
                            }
                        });
                        const turnState = seg.turn?.state as string | undefined;
                        const showAbortedBar =
                            (turnState === "aborted" || turnState === "interrupted") &&
                            !hasAssistantReply;
                        const showFailedFallback =
                            turnState === "failed" &&
                            Boolean(seg.turn?.error?.trim()) &&
                            !hasErrorItem;
                        const isActiveSeg =
                            segIdx === timeline.segments.length - 1 &&
                            isThreadRunning &&
                            !hasNewPendingTurn;
                        const lastBlock = seg.blocks.at(-1);
                        const hasTrailingActiveStep =
                            lastBlock?.kind === "process_group" ||
                            (lastBlock?.kind === "single_tool" &&
                                lastBlock.call.status === "running") ||
                            (lastBlock?.kind === "item" && Boolean(lastBlock.isStreaming));
                        const showPreReplyInSeg =
                            isActiveSeg && !hasAssistantReply && !hasTrailingActiveStep;
                        const parsedSegStart = seg.userMessage?.createdAt
                            ? Date.parse(seg.userMessage.createdAt)
                            : Number.NaN;
                        const segmentStartMs = Number.isFinite(parsedSegStart)
                            ? parsedSegStart
                            : undefined;
                        const isMultiSegmentTurn = Boolean(
                            seg.turnId && (turnSegCounts.get(seg.turnId) ?? 0) > 1,
                        );
                        const isLastSegmentOfTurn =
                            !seg.turnId ||
                            segIdx === timeline.segments.length - 1 ||
                            timeline.segments[segIdx + 1]?.turnId !== seg.turnId;

                        return (
                            <section
                                key={seg.id}
                                className={styles.turnSegment}
                                data-segment-id={seg.id}
                            >
                                {seg.userMessage && (
                                    <StepItemView
                                        item={seg.userMessage}
                                        sessionId={sessionId}
                                        threadId={seg.threadId}
                                        turn={seg.turn}
                                        findQuery={findQuery}
                                    />
                                )}
                                {seg.blocks.map((block, bIdx) => {
                                    if (block.kind === "process_group") {
                                        const isTrailingLive =
                                            isActiveSeg &&
                                            !hasAssistantReply &&
                                            bIdx === seg.blocks.length - 1;
                                        return (
                                            <TurnProcessGroup
                                                key={block.id}
                                                id={block.id}
                                                steps={block.steps}
                                                toolCount={block.toolCount}
                                                isRunning={block.isRunning || isTrailingLive}
                                                phaseLabel={isTrailingLive ? phaseLabel : undefined}
                                                phaseDetail={
                                                    isTrailingLive ? phaseDetail : undefined
                                                }
                                                turn={seg.turn}
                                                segmentStartMs={segmentStartMs}
                                                isMultiSegmentTurn={isMultiSegmentTurn}
                                                sessionId={sessionId}
                                                threadId={seg.threadId}
                                                streamingItemIds={timeline.streamingItemIds}
                                                findQuery={findQuery}
                                            />
                                        );
                                    }
                                    if (block.kind === "single_tool") {
                                        return (
                                            <SemanticToolCallView
                                                key={block.call.id}
                                                call={block.call}
                                                result={block.result}
                                                sessionId={sessionId}
                                                findQuery={findQuery}
                                            />
                                        );
                                    }
                                    return (
                                        <StepItemView
                                            key={block.item.id}
                                            item={block.item}
                                            sessionId={sessionId}
                                            threadId={seg.threadId}
                                            turn={
                                                block.item.kind === "assistant_message" &&
                                                !isLastSegmentOfTurn
                                                    ? undefined
                                                    : seg.turn
                                            }
                                            isStreaming={Boolean(block.isStreaming)}
                                            isLastAssistantInSegment={
                                                bIdx === lastAssistantBlockIdx
                                            }
                                            findQuery={findQuery}
                                        />
                                    );
                                })}
                                {showPreReplyInSeg && (
                                    <TurnProcessGroup
                                        id={`pre:${seg.id}`}
                                        steps={[]}
                                        toolCount={0}
                                        isRunning
                                        phaseLabel={phaseLabel}
                                        phaseDetail={phaseDetail}
                                        turn={seg.turn}
                                        segmentStartMs={segmentStartMs}
                                        isMultiSegmentTurn={isMultiSegmentTurn}
                                        sessionId={sessionId}
                                        threadId={seg.threadId}
                                    />
                                )}
                                {showAbortedBar && (
                                    <div
                                        className={styles.abortedTurnBar}
                                        data-testid="turn-aborted-indicator"
                                        role="status"
                                    >
                                        <span
                                            className={styles.abortedTurnDot}
                                            aria-hidden="true"
                                        />
                                        <span>
                                            {t(
                                                turnState === "interrupted"
                                                    ? "Interrupted"
                                                    : "Aborted",
                                            )}
                                        </span>
                                    </div>
                                )}
                                {showFailedFallback && (
                                    <div className={styles.errorBox} role="alert">
                                        {seg.turn!.error}
                                    </div>
                                )}
                            </section>
                        );
                    })}

                    {optimistic.map((opt) => (
                        <div key={opt.id} className={styles.userRow}>
                            <div className={`${styles.userBubble} ${styles.userBubbleOptimistic}`}>
                                <div className={styles.userText}>{opt.text}</div>
                            </div>
                        </div>
                    ))}

                    {pendingSteers.map((st) => (
                        <div
                            key={st.id}
                            className={styles.userRow}
                            data-testid="pending-steer-bubble"
                        >
                            <div
                                className={`${styles.userBubble} ${styles.userBubblePendingSteer}`}
                            >
                                <span className={styles.pendingSteerBadge}>
                                    {locale === "zh" ? "插话 · 待生效" : "Steer · Pending"}
                                </span>
                                <div className={styles.userText}>{st.prompt}</div>
                            </div>
                        </div>
                    ))}

                    {hasNewPendingTurn && (isThreadRunning || Boolean(timeline.startupPhase)) && (
                        <TurnProcessGroup
                            id={`pre:${threadId}:${timeline.startupPhase?.turnId ?? "pending"}`}
                            steps={[]}
                            toolCount={0}
                            isRunning
                            phaseLabel={phaseLabel}
                            phaseDetail={phaseDetail}
                            sessionId={sessionId}
                            threadId={threadId}
                        />
                    )}

                    <TranscriptWaitingBar
                        thread={thread}
                        isCompacting={timeline.isCompacting}
                        subagents={subagents}
                        activeTaskLabel={activeTaskLabel}
                        onOpenSubagents={onOpenSubagents}
                    />

                    {effectiveSurface === "main" && (
                        <HandoffInlineBar
                            sessionId={sessionId}
                            threadId={threadId}
                            mode="cache_expired"
                        />
                    )}

                    {!hideInlineInteractions && (
                        <InteractionBar
                            interactions={pendingInteractions}
                            sessionId={sessionId}
                            surface={effectiveSurface}
                            onOpenSubagents={onOpenSubagents}
                        />
                    )}

                    {effectiveSurface === "main" &&
                        thread?.suggestedPrompt &&
                        thread.status === "idle" && (
                            <button
                                type="button"
                                className={styles.suggestedPrompt}
                                onClick={() =>
                                    client.setDraftText(threadId, thread.suggestedPrompt!)
                                }
                            >
                                <SparklesIcon size={13} />
                                <span>{thread.suggestedPrompt}</span>
                            </button>
                        )}
                </div>
            </div>

            {feedUi.showScrollBottom && (
                <button
                    type="button"
                    className={styles.scrollBottomPill}
                    data-testid="scroll-bottom-pill"
                    onClick={() => {
                        const el = scrollRef.current;
                        if (!el) return;
                        stickToBottomRef.current = true;
                        setFeedUi((p) => ({ ...p, showScrollBottom: false }));
                        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                    }}
                >
                    <ArrowDownIcon size={13} />
                    <span>{t("Scroll to bottom")}</span>
                </button>
            )}

            {feedUi.selection && effectiveSurface === "main" && (
                <div
                    className={styles.selectionToolbar}
                    data-selection-toolbar="true"
                    style={{ top: feedUi.selection.top, left: feedUi.selection.left }}
                >
                    <button
                        type="button"
                        className={styles.selectionToolbarBtn}
                        onClick={() => {
                            client.setDraftQuote(threadId, {
                                itemId: "selection",
                                text: feedUi.selection!.text,
                            });
                            window.getSelection()?.removeAllRanges();
                            setFeedUi((p) => ({ ...p, selection: null }));
                        }}
                    >
                        <QuoteIcon size={12} />
                        <span>{t("Cite")}</span>
                    </button>
                    <button
                        type="button"
                        className={styles.selectionToolbarBtn}
                        onClick={() => {
                            const text = feedUi.selection!.text;
                            window.getSelection()?.removeAllRanges();
                            setFeedUi((p) => ({ ...p, selection: null }));
                            if (onAskInSideChat) {
                                onAskInSideChat(text);
                            } else {
                                client.openSheetPanel(sessionId, "side-chat");
                                const existingSide = Object.values(state.server.threads)
                                    .filter(
                                        (th) =>
                                            th.sessionId === sessionId && th.role === "sidechat",
                                    )
                                    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
                                if (existingSide) {
                                    client.setSheetState(sessionId, {
                                        selectedSideChatId: existingSide.id,
                                    });
                                    client.setDraftQuote(existingSide.id, {
                                        itemId: "selection",
                                        text,
                                    });
                                }
                            }
                        }}
                    >
                        <MessageSquareIcon size={12} />
                        <span>{t("Ask in side chat")}</span>
                    </button>
                </div>
            )}

            {effectiveSurface === "main" && (
                <TurnMinimap
                    entries={minimapEntries}
                    activeId={feedUi.activeSegmentId ?? timeline.segments.at(-1)?.id}
                    hasOlder={timeline.hasMore}
                    loadingOlder={Boolean(feedUi.loadingOlder)}
                    onLoadOlder={() => void handleLoadMore()}
                    onJumpToSegment={(segId) => {
                        setFeedUi((p) => ({ ...p, activeSegmentId: segId }));
                        if (collapsedSet.has(segId)) expandSegmentIds([segId]);
                        window.requestAnimationFrame(() =>
                            scrollRef.current
                                ?.querySelector<HTMLElement>(`[data-segment-id="${segId}"]`)
                                ?.scrollIntoView({ behavior: "smooth", block: "start" }),
                        );
                    }}
                />
            )}
        </div>
    );
}
