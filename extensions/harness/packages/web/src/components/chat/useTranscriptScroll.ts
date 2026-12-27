import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import {
    AUTO_COLLAPSE_THRESHOLD,
    KEEP_RECENT_TURNS,
    type TurnSection,
} from "./groupTurnSections.js";

export function useTranscriptScroll({
    activeId,
    items,
    turnSections,
    activeMatchId,
}: {
    activeId?: string;
    items: readonly C.StepItem[];
    turnSections: readonly TurnSection[];
    activeMatchId?: string;
}) {
    const transcriptRef = useRef<HTMLDivElement | null>(null);
    const innerRef = useRef<HTMLDivElement | null>(null);
    const stickyRef = useRef(true);
    const scrollRafRef = useRef<number | undefined>(undefined);
    const pendingJumpRef = useRef<{ turnKey: string; anchorItemId: string } | null>(null);
    const prependScrollRef = useRef<{
        threadId: string;
        scrollHeight: number;
        scrollTop: number;
    } | null>(null);

    const [isAtBottom, setIsAtBottom] = useState(true);
    const [expandedOldTurns, setExpandedOldTurns] = useState<ReadonlySet<string>>(() => new Set());
    const [activeTurnKey, setActiveTurnKey] = useState<string | undefined>();

    const collapseCutoff =
        turnSections.length > AUTO_COLLAPSE_THRESHOLD ? turnSections.length - KEEP_RECENT_TURNS : 0;
    const collapsedTurnKeys = useMemo(
        () =>
            collapseCutoff > 0
                ? turnSections
                      .slice(0, collapseCutoff)
                      .filter((sec) => !expandedOldTurns.has(sec.key))
                      .map((sec) => sec.key)
                : [],
        [turnSections, collapseCutoff, expandedOldTurns],
    );
    const collapsedTurnKeySet = useMemo(() => new Set(collapsedTurnKeys), [collapsedTurnKeys]);

    const expandTurns = useStableCallback((keys: Iterable<string>) => {
        setExpandedOldTurns((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const k of keys) {
                if (!next.has(k)) {
                    next.add(k);
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    });

    useEffect(() => {
        stickyRef.current = true;
        prependScrollRef.current = null;
        pendingJumpRef.current = null;
        setIsAtBottom(true);
        setExpandedOldTurns(new Set());
        setActiveTurnKey(undefined);
    }, [activeId]);

    useEffect(
        () => () => {
            if (scrollRafRef.current !== undefined) {
                cancelAnimationFrame(scrollRafRef.current);
                scrollRafRef.current = undefined;
            }
        },
        [],
    );

    const scrollToTurnAnchor = useStableCallback((turnKey: string, anchorItemId: string) => {
        const c = transcriptRef.current;
        if (!c) return;
        const target =
            c.querySelector<HTMLElement>(`[data-item-id="${anchorItemId}"]`) ??
            c.querySelector<HTMLElement>(`[data-turn-key="${turnKey}"]`);
        target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });

    useEffect(() => {
        if (!activeMatchId) return;
        const hit = turnSections.find(
            (sec) => collapsedTurnKeySet.has(sec.key) && sec.itemIds.includes(activeMatchId),
        );
        if (hit) {
            expandTurns([hit.key]);
            return;
        }
        transcriptRef.current
            ?.querySelector<HTMLElement>(`[data-item-id="${activeMatchId}"]`)
            ?.scrollIntoView?.({ block: "center" });
    }, [activeMatchId, turnSections, collapsedTurnKeySet, expandedOldTurns, expandTurns]);

    useEffect(() => {
        const pending = pendingJumpRef.current;
        if (!pending || collapsedTurnKeySet.has(pending.turnKey)) return;
        pendingJumpRef.current = null;
        scrollToTurnAnchor(pending.turnKey, pending.anchorItemId);
    }, [expandedOldTurns, collapsedTurnKeySet, scrollToTurnAnchor]);

    const handleSelectMinimapTurn = useStableCallback((turnKey: string, anchorItemId: string) => {
        stickyRef.current = false;
        setActiveTurnKey(turnKey);
        if (collapsedTurnKeySet.has(turnKey)) {
            pendingJumpRef.current = { turnKey, anchorItemId };
            expandTurns([turnKey]);
            return;
        }
        scrollToTurnAnchor(turnKey, anchorItemId);
    });

    const syncActiveTurnFromScroll = useStableCallback(() => {
        const container = transcriptRef.current;
        const inner = innerRef.current;
        if (!container || !inner || turnSections.length < 2) return;
        const probeY = container.getBoundingClientRect().top + 80;
        let found: string | undefined;
        for (const el of inner.querySelectorAll<HTMLElement>("[data-turn-key]")) {
            if (el.getBoundingClientRect().top <= probeY) found = el.dataset.turnKey;
            else if (!found) {
                found = el.dataset.turnKey;
                break;
            }
        }
        if (found) setActiveTurnKey((prev) => (prev === found ? prev : found));
    });

    const last = items[items.length - 1];
    const lastLen = last
        ? "text" in last
            ? last.text.length
            : last.kind === "tool_call"
              ? (last.output?.length ?? 0)
              : 0
        : 0;
    const firstSeq = items[0]?.seq;

    useLayoutEffect(() => {
        const el = transcriptRef.current;
        if (!el) return;
        const prep = prependScrollRef.current;
        if (prep && prep.threadId === activeId && el.scrollHeight > prep.scrollHeight) {
            el.scrollTop = prep.scrollTop + (el.scrollHeight - prep.scrollHeight);
            prependScrollRef.current = null;
            return;
        }
        if (stickyRef.current) el.scrollTop = el.scrollHeight;
    }, [items.length, firstSeq, lastLen, activeId]);

    useEffect(() => {
        const inner = innerRef.current;
        if (!inner || typeof ResizeObserver === "undefined") return undefined;
        const obs = new ResizeObserver(() => {
            if (stickyRef.current && transcriptRef.current)
                transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
        });
        obs.observe(inner);
        return () => obs.disconnect();
    }, [activeId]);

    const handleScroll = useStableCallback(() => {
        const el = transcriptRef.current;
        if (!el) return;
        const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        stickyRef.current = near;
        setIsAtBottom(near);
        if (scrollRafRef.current === undefined) {
            scrollRafRef.current = requestAnimationFrame(() => {
                scrollRafRef.current = undefined;
                syncActiveTurnFromScroll();
            });
        }
    });

    const scrollToBottom = useStableCallback((scrollDom = true) => {
        if (scrollDom && transcriptRef.current)
            transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
        stickyRef.current = true;
        setIsAtBottom(true);
    });

    const preparePrependScroll = useStableCallback((threadId: string) => {
        if (!transcriptRef.current) return;
        stickyRef.current = false;
        prependScrollRef.current = {
            threadId,
            scrollHeight: transcriptRef.current.scrollHeight,
            scrollTop: transcriptRef.current.scrollTop,
        };
    });

    return {
        transcriptRef,
        innerRef,
        isAtBottom,
        collapsedTurnKeys,
        collapsedTurnKeySet,
        expandTurns,
        activeTurnKey,
        handleScroll,
        scrollToBottom,
        handleSelectMinimapTurn,
        preparePrependScroll,
    };
}
