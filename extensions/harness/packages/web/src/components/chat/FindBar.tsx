import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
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
    className?: string;
    testId?: string;
    ariaLabel?: string;
    inputAriaLabel?: string;
    placeholder?: string;
    compact?: boolean;
    disableWindowEscape?: boolean;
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
    className,
    testId = "find-bar",
    ariaLabel,
    inputAriaLabel,
    placeholder,
    compact = false,
    disableWindowEscape = false,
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
        if (!open || disableWindowEscape) return undefined;
        const onWindowKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            if (document.querySelector(".ui-dialog")) return;
            e.preventDefault();
            onClose();
        };
        window.addEventListener("keydown", onWindowKey);
        return () => window.removeEventListener("keydown", onWindowKey);
    }, [open, disableWindowEscape, onClose]);

    if (!open) return null;

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
        }
        if (event.key === "Enter" && (!compact || matchCount > 0)) {
            event.preventDefault();
            if (event.shiftKey) onPrev();
            else onNext();
        }
    };

    const sep = compact ? "/" : " / ";
    const counterText =
        query.trim().length === 0
            ? ""
            : matchCount === 0
              ? `0${sep}0`
              : `${activeMatchIndex + 1}${sep}${matchCount}`;
    const iconSz = compact ? 12 : 14;
    const navBtn = (
        label: string,
        title: string | undefined,
        disabled: boolean,
        onClick: () => void,
        icon: ReactNode,
    ) =>
        compact ? (
            <button
                type="button"
                className="fv-icon-btn"
                aria-label={label}
                disabled={disabled}
                onClick={onClick}
            >
                {icon}
            </button>
        ) : (
            <Button
                variant="ghost"
                size="icon"
                aria-label={label}
                title={title}
                disabled={disabled}
                onClick={onClick}
            >
                {icon}
            </Button>
        );

    return (
        <div
            className={className ?? "find-bar"}
            role="search"
            aria-label={ariaLabel ?? (compact ? undefined : t("Find in thread"))}
            data-testid={testId}
        >
            <SearchIcon
                size={iconSz}
                className={compact ? "fv-find-icon" : undefined}
                style={compact ? undefined : { color: "var(--text-muted)", flexShrink: 0 }}
            />
            <input
                ref={inputRef}
                type={compact ? "search" : "text"}
                className={compact ? "fv-find-input" : "find-bar-input"}
                aria-label={inputAriaLabel ?? t("Find in conversation")}
                placeholder={placeholder ?? t("Find in thread...")}
                value={query}
                onChange={(event) => onChangeQuery(event.target.value)}
                onKeyDown={handleKeyDown}
            />
            {counterText.length > 0 && (
                <span
                    className={compact ? "fv-find-count mono tabular-nums" : "find-bar-count mono"}
                >
                    {counterText}
                </span>
            )}
            {navBtn(
                t("Previous match"),
                t("Previous match (Shift+Enter)"),
                matchCount === 0,
                onPrev,
                <ChevronUpIcon size={iconSz} />,
            )}
            {navBtn(
                t("Next match"),
                t("Next match (Enter)"),
                matchCount === 0,
                onNext,
                <ChevronDownIcon size={iconSz} />,
            )}
            {navBtn(t("Close find"), t("Close (Esc)"), false, onClose, <XIcon size={iconSz} />)}
        </div>
    );
}
