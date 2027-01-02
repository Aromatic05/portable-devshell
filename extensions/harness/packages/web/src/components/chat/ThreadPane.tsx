import {
    selectPendingInteractionsForSession,
    selectPendingInteractionsForThread,
    type ClientState,
} from "@portable-devshell/harness-client-runtime";
import { useMemo, useRef } from "react";

import { shallowEqual, useHarnessSelector } from "../../context/HarnessContext.js";
import styles from "../../styles/Chat.module.css";
import { Composer } from "./Composer.js";
import { FindBar } from "./FindBar.js";
import { HandoffInlineBar } from "./HandoffInlineBar.js";
import { InteractionBar } from "./InteractionBar.js";
import { TranscriptFeed } from "./TranscriptFeed.js";

export interface ThreadPaneProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly surface: "main" | "sidechat" | "subagent";
    readonly paneId?: string;
    readonly visible?: boolean;
    readonly hideComposer?: boolean;
    readonly findOpen?: boolean;
    readonly onCloseFind?: () => void;
    readonly scrollContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
    readonly onAskInSideChat?: (text: string) => void;
    readonly onOpenSubagents?: (subagentId?: string) => void;
    readonly onOpenTerminal?: () => void;
}

/**
 * ONE unified conversation shell shared by Main Chat, SideChat, and Subagents (`owned` & `projected`).
 * Composes: optional `<FindBar>` -> `<TranscriptFeed>` -> pinned `<InteractionBar>` -> `<HandoffInlineBar>` -> `<Composer>`.
 */
export function ThreadPane({
    sessionId,
    threadId,
    surface,
    paneId,
    visible = true,
    hideComposer = false,
    findOpen = false,
    onCloseFind,
    scrollContainerRef,
    onAskInSideChat,
    onOpenSubagents,
    onOpenTerminal,
}: ThreadPaneProps) {
    const slice = useHarnessSelector(
        (s) => ({
            pendingInteractions: s.server.pendingInteractions,
            threads: s.server.threads,
            hasPendingSwitch:
                surface === "main" && Boolean(s.server.sessions[sessionId]?.pendingSwitch),
        }),
        shallowEqual,
    );
    const localScrollRef = useRef<HTMLDivElement | null>(null);
    const scrollRef = scrollContainerRef ?? localScrollRef;

    const effectivePaneId = paneId ?? (surface === "main" ? "main" : `${surface}:${threadId}`);

    const threadInteractions = useMemo(
        () =>
            selectPendingInteractionsForThread(
                { server: { pendingInteractions: slice.pendingInteractions } } as ClientState,
                threadId,
            ),
        [slice.pendingInteractions, threadId],
    );

    const childPendingInteractions = useMemo(() => {
        if (surface !== "main") return [];
        return selectPendingInteractionsForSession(
            {
                server: {
                    pendingInteractions: slice.pendingInteractions,
                    threads: slice.threads,
                },
            } as ClientState,
            sessionId,
        ).filter((i) => i.threadId !== threadId);
    }, [surface, slice.pendingInteractions, slice.threads, sessionId, threadId]);

    const hasDockBanners =
        threadInteractions.length > 0 ||
        childPendingInteractions.length > 0 ||
        slice.hasPendingSwitch;

    return (
        <div
            className={
                surface === "main"
                    ? styles.threadPane
                    : `${styles.threadPane} ${styles.threadPaneCompact}`
            }
            data-surface={surface}
            data-thread-id={threadId}
        >
            {findOpen && onCloseFind && (
                <FindBar
                    paneId={effectivePaneId}
                    feedContainerRef={scrollRef}
                    onClose={onCloseFind}
                />
            )}

            <TranscriptFeed
                sessionId={sessionId}
                threadId={threadId}
                surface={surface}
                paneId={effectivePaneId}
                visible={visible}
                hideInlineInteractions
                scrollContainerRef={scrollRef}
                onAskInSideChat={onAskInSideChat}
                onOpenSubagents={onOpenSubagents}
            />

            {hasDockBanners && (
                <div
                    className={
                        surface === "main"
                            ? styles.threadDockBanners
                            : `${styles.threadDockBanners} ${styles.threadDockBannersCompact}`
                    }
                >
                    <InteractionBar
                        interactions={threadInteractions}
                        childPendingInteractions={childPendingInteractions}
                        sessionId={sessionId}
                        surface={surface}
                        onOpenSubagents={onOpenSubagents}
                    />
                    {surface === "main" && (
                        <HandoffInlineBar sessionId={sessionId} threadId={threadId} />
                    )}
                </div>
            )}

            {!hideComposer && (
                <Composer
                    key={threadId}
                    sessionId={sessionId}
                    threadId={threadId}
                    surface={surface}
                    compact={surface !== "main"}
                    onOpenTerminal={onOpenTerminal}
                />
            )}
        </div>
    );
}
