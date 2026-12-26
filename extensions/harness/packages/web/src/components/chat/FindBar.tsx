import { useEffect, useRef, type KeyboardEvent } from "react";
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
    const inputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (open) {
            inputRef.current?.focus();
            inputRef.current?.select();
        }
    }, [open]);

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
        <div className="find-bar" role="search" aria-label="Find in thread" data-testid="find-bar">
            <SearchIcon size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <input
                ref={inputRef}
                type="text"
                className="find-bar-input"
                aria-label="Find in conversation"
                placeholder="Find in thread..."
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
                aria-label="Previous match"
                title="Previous match (Shift+Enter)"
                disabled={matchCount === 0}
                onClick={onPrev}
            >
                <ChevronUpIcon size={14} />
            </Button>
            <Button
                variant="ghost"
                size="icon"
                aria-label="Next match"
                title="Next match (Enter)"
                disabled={matchCount === 0}
                onClick={onNext}
            >
                <ChevronDownIcon size={14} />
            </Button>
            <Button
                variant="ghost"
                size="icon"
                aria-label="Close find"
                title="Close (Esc)"
                onClick={onClose}
            >
                <XIcon size={14} />
            </Button>
        </div>
    );
}
