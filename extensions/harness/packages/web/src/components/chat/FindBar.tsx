import { selectFindQuery } from "@portable-devshell/harness-client-runtime";
import { useCallback, useEffect, useRef } from "react";

import { useHarness, useHarnessState, useI18n } from "../../context/HarnessContext.js";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "../ui/Icons.js";
import styles from "../../styles/Chat.module.css";

export interface FindBarProps {
    readonly paneId?: string;
    readonly feedContainerRef: React.MutableRefObject<HTMLDivElement | null>;
    readonly onClose: () => void;
}

/**
 * Per-pane In-transcript FindBar (R27):
 * - Updates `ui.findQueryByPane[paneId]` so Main Chat and SideChat never leak search highlights.
 * - Auto-expands collapsed tools/process groups and highlights hits across prose & code blocks.
 * - Tracks match index & count via DOM refs (0 `useState`).
 */
export function FindBar({ paneId = "main", feedContainerRef, onClose }: FindBarProps) {
    const { client } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const query = selectFindQuery(state, paneId) ?? "";

    const inputRef = useRef<HTMLInputElement | null>(null);
    const countRef = useRef<HTMLSpanElement | null>(null);
    const activeIdxRef = useRef(0);

    const focusHit = useCallback(
        (targetIndex: number) => {
            const root = feedContainerRef.current;
            const countEl = countRef.current;
            if (!root) {
                if (countEl) countEl.textContent = "0/0";
                return;
            }
            const marks = Array.from(root.querySelectorAll<HTMLElement>("mark.harness-find-hit"));
            for (const m of marks) m.classList.remove("harness-find-hit-active");
            if (marks.length === 0) {
                activeIdxRef.current = 0;
                if (countEl) countEl.textContent = "0/0";
                return;
            }
            const clamped = ((targetIndex % marks.length) + marks.length) % marks.length;
            activeIdxRef.current = clamped;
            if (countEl) countEl.textContent = `${clamped + 1}/${marks.length}`;
            const active = marks[clamped];
            if (active) {
                active.classList.add("harness-find-hit-active");
                active.scrollIntoView({ block: "center", behavior: "smooth" });
            }
        },
        [feedContainerRef],
    );

    useEffect(() => {
        inputRef.current?.focus();
    }, []);

    // Wait briefly after query changes so auto-expanded tools & MarkdownView highlights mount.
    useEffect(() => {
        const timer = window.setTimeout(() => focusHit(0), 60);
        return () => window.clearTimeout(timer);
    }, [query, focusHit]);

    const close = () => {
        client.setFindQuery(undefined, paneId);
        onClose();
    };

    return (
        <div className={styles.findBar} role="search" aria-label={t("Find in thread")}>
            <SearchIcon size={13} className={styles.findIcon} />
            <input
                ref={inputRef}
                className={styles.findInput}
                value={query}
                onChange={(e) => client.setFindQuery(e.target.value, paneId)}
                onKeyDown={(e) => {
                    if (e.key === "Escape") {
                        e.preventDefault();
                        close();
                    } else if (e.key === "Enter") {
                        e.preventDefault();
                        focusHit(e.shiftKey ? activeIdxRef.current - 1 : activeIdxRef.current + 1);
                    }
                }}
                placeholder={t("Find in thread...")}
                aria-label={t("Find in conversation")}
            />
            <span ref={countRef} className={styles.findCount}>
                0/0
            </span>
            <button
                type="button"
                className={styles.findNavBtn}
                aria-label={t("Previous match")}
                title={t("Previous match (Shift+Enter)")}
                onClick={() => focusHit(activeIdxRef.current - 1)}
            >
                <ChevronUpIcon size={13} />
            </button>
            <button
                type="button"
                className={styles.findNavBtn}
                aria-label={t("Next match")}
                title={t("Next match (Enter)")}
                onClick={() => focusHit(activeIdxRef.current + 1)}
            >
                <ChevronDownIcon size={13} />
            </button>
            <button
                type="button"
                className={styles.findNavBtn}
                aria-label={t("Close find")}
                title={t("Close (Esc)")}
                onClick={close}
            >
                <XIcon size={13} />
            </button>
        </div>
    );
}
