import { useEffect, useRef, type KeyboardEvent } from "react";
import { useI18n } from "../../lib/i18n.js";
import { Button } from "../ui/Button.js";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "../ui/Icons.js";

export interface FindBarProps {
    open: boolean;
    query: string;
    matchCount: number;
    activeMatchIndex: number;
    onChangeQuery: (query: string) => void;
    onNext: () => void;
    onPrev: () => void;
    onClose: () => void;
}

export function FindBar({
    open,
    query,
    matchCount,
    activeMatchIndex,
    onChangeQuery,
    onNext,
    onPrev,
    onClose,
}: FindBarProps) {
    const { t } = useI18n();
    const inputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (open) {
            inputRef.current?.focus();
            inputRef.current?.select();
        }
    }, [open]);

    useEffect(() => {
        if (!open) return undefined;
        const onWindowKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            if (document.querySelector(".ui-dialog")) return;
            e.preventDefault();
            onClose();
        };
        window.addEventListener("keydown", onWindowKey);
        return () => window.removeEventListener("keydown", onWindowKey);
    }, [open, onClose]);

    if (!open) {
        return null;
    }

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
        }
        if (event.key === "Enter") {
            event.preventDefault();
            if (event.shiftKey) {
                onPrev();
            } else {
                onNext();
            }
        }
    };

    const counterText =
        query.trim().length === 0
            ? ""
            : matchCount === 0
              ? "0 / 0"
              : `${activeMatchIndex + 1} / ${matchCount}`;

    return (
        <div
            className="find-bar"
            role="search"
            aria-label={t("Find in thread")}
            data-testid="find-bar"
        >
            <SearchIcon size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <input
                ref={inputRef}
                type="text"
                className="find-bar-input"
                aria-label={t("Find in conversation")}
                placeholder={t("Find in thread...")}
                value={query}
                onChange={(event) => onChangeQuery(event.target.value)}
                onKeyDown={handleKeyDown}
            />
            {counterText.length > 0 ? (
                <span className="find-bar-count mono">{counterText}</span>
            ) : null}
            <Button
                variant="ghost"
                size="icon"
                aria-label={t("Previous match")}
                title={t("Previous match (Shift+Enter)")}
                disabled={matchCount === 0}
                onClick={onPrev}
            >
                <ChevronUpIcon size={14} />
            </Button>
            <Button
                variant="ghost"
                size="icon"
                aria-label={t("Next match")}
                title={t("Next match (Enter)")}
                disabled={matchCount === 0}
                onClick={onNext}
            >
                <ChevronDownIcon size={14} />
            </Button>
            <Button
                variant="ghost"
                size="icon"
                aria-label={t("Close find")}
                title={t("Close (Esc)")}
                onClick={onClose}
            >
                <XIcon size={14} />
            </Button>
        </div>
    );
}
