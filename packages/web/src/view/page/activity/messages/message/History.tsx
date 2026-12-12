import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { parseContextMessageDirective } from "@portable-devshell/shared";

import type { WebMessageEntry } from "../Model.js";

function findScrollParent(node: HTMLElement | null): HTMLElement | null {
    let current = node?.parentElement ?? null;
    while (current !== null && current !== document.body && current !== document.documentElement) {
        const style = window.getComputedStyle(current);
        const overflowY = style.overflowY;
        if (
            (overflowY === "auto" || overflowY === "scroll") &&
            current.scrollHeight > current.clientHeight + 1
        ) {
            return current;
        }
        current = current.parentElement;
    }
    return null;
}

export const MessageHistory = memo(function MessageHistory({
    entries,
    error,
    threadKey,
}: {
    entries: readonly WebMessageEntry[];
    error?: string;
    threadKey: string;
}) {
    const historyRef = useRef<HTMLDivElement>(null);
    const historyEndRef = useRef<HTMLDivElement>(null);
    const followBottomRef = useRef(true);
    const previousThreadKeyRef = useRef<string>();
    const latestEntryId = entries.at(-1)?.id;

    useLayoutEffect(() => {
        if (previousThreadKeyRef.current !== threadKey) {
            previousThreadKeyRef.current = threadKey;
            followBottomRef.current = true;
        }
        const end = historyEndRef.current;
        if (
            followBottomRef.current &&
            typeof end?.scrollIntoView === "function"
        ) {
            end.scrollIntoView({ block: "end" });
        }
    }, [latestEntryId, threadKey]);

    useEffect(() => {
        const container = historyRef.current;
        const scrollParent = findScrollParent(container);
        const updateFollowBottom = () => {
            const el = historyRef.current;
            if (el !== null && el.scrollHeight > el.clientHeight + 1) {
                const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
                followBottomRef.current = distance <= 96;
                return;
            }
            const parent = findScrollParent(el);
            if (parent !== null) {
                const distance =
                    parent.scrollHeight - parent.clientHeight - parent.scrollTop;
                followBottomRef.current = distance <= 96;
                return;
            }
            const distanceFromBottom =
                document.documentElement.scrollHeight -
                window.innerHeight -
                window.scrollY;
            followBottomRef.current = distanceFromBottom <= 96;
        };
        container?.addEventListener("scroll", updateFollowBottom, {
            passive: true,
        });
        scrollParent?.addEventListener("scroll", updateFollowBottom, {
            passive: true,
        });
        window.addEventListener("scroll", updateFollowBottom, {
            passive: true,
        });
        return () => {
            container?.removeEventListener("scroll", updateFollowBottom);
            scrollParent?.removeEventListener("scroll", updateFollowBottom);
            window.removeEventListener("scroll", updateFollowBottom);
        };
    }, [threadKey]);

    return (
        <div
            aria-label="Message history"
            className="message-history"
            ref={historyRef}
            role="log"
        >
            {error === undefined ? null : <p className="error" role="alert">{error}</p>}
            {entries.length === 0 && error === undefined ? (
                <p className="empty">No Comments or Reports yet.</p>
            ) : (
                entries.map((entry) => {
                    const parsed =
                        entry.kind === "comment"
                            ? parseContextMessageDirective(entry.text)
                            : { body: entry.text };
                    return (
                        <article
                            className={`message-entry ${entry.kind}`}
                            key={entry.id}
                        >
                            <div className="message-meta">
                                <strong>
                                    {entry.kind === "comment" ? "You" : "Agent"}
                                </strong>
                                <time dateTime={entry.at}>
                                    {formatMessageDate(entry.at)}
                                </time>
                                {parsed.directive === undefined ? null : (
                                    <span className="message-control-chip">
                                        #{parsed.directive}
                                    </span>
                                )}
                                {entry.kind === "comment" &&
                                entry.status !== "delivered" ? (
                                    <span className="result pending">
                                        {entry.status}
                                    </span>
                                ) : null}
                            </div>
                            {entry.status === "failed" ? <div className="error" role="alert">
                                <p>Delivery failed{entry.error === undefined ? "." : `: ${entry.error}`}</p>
                                {entry.failedAt === undefined ? null : <time dateTime={entry.failedAt}>{formatMessageDate(entry.failedAt)}</time>}
                                <p>Check that the Context is active and the instance is available before sending again. A disabled Context requires a new Context.</p>
                            </div> : null}
                            {parsed.body.length === 0 ? null : (
                                <p>{parsed.body}</p>
                            )}
                        </article>
                    );
                })
            )}
            <div
                aria-hidden="true"
                className="message-history-end"
                ref={historyEndRef}
            />
        </div>
    );
});

export function formatMessageDate(value: string, now = new Date()): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    const sameYear = date.getFullYear() === now.getFullYear();
    const sameDay =
        sameYear &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
    return new Intl.DateTimeFormat(undefined, {
        ...(sameDay
            ? {}
            : {
                  day: "numeric",
                  month: "short",
                  ...(sameYear ? {} : { year: "numeric" as const }),
              }),
        hour: "2-digit",
        minute: "2-digit",
    }).format(date);
}
