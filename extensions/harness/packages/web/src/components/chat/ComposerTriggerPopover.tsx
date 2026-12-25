import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TriggerChar, TriggerSourceGroup } from "../../lib/composerTrigger.js";
import "../../styles/composer.css";
import { FileIcon, SparklesIcon, TerminalIcon } from "../ui/Icons.js";

export type TriggerKind = "/" | "$" | "@";

export type TriggerSourceBadge =
    "Harness" | "Provider" | "Repo" | "Project" | "Personal" | "System" | "Plugin";

export type TriggerAction =
    | "compact"
    | "spawn"
    | "diff"
    | "memory"
    | "rollback"
    | "settings"
    | "model"
    | "plan"
    | "clear"
    | "fork"
    | "usage";

export interface TriggerSuggestion {
    id: string;
    kind: TriggerKind;
    name: string;
    description: string;
    insertText: string;
    action?: TriggerAction;
    sourceBadge?: TriggerSourceBadge;
    sourceGroup?: TriggerSourceGroup;
    argumentHint?: string;
    searchAliases?: readonly string[];
}

export interface ComposerTriggerPopoverProps {
    id?: string;
    open: boolean;
    kind: TriggerKind;
    triggerChar?: TriggerChar;
    query: string;
    items: readonly TriggerSuggestion[];
    activeIndex: number;
    loading?: boolean;
    anchorRef?: RefObject<HTMLElement | null>;
    onHoverIndex: (index: number) => void;
    onSelect: (item: TriggerSuggestion) => void;
    onDismiss?: () => void;
}

function renderItemName(name: string) {
    if (name.startsWith("/skill:")) {
        return (
            <>
                <span className="trigger-item-prefix">/skill:</span>
                <span>{name.slice("/skill:".length)}</span>
            </>
        );
    }
    return name;
}

export function ComposerTriggerPopover({
    id,
    open,
    kind,
    triggerChar,
    query,
    items,
    activeIndex,
    loading = false,
    anchorRef,
    onHoverIndex,
    onSelect,
    onDismiss,
}: ComposerTriggerPopoverProps) {
    const generatedId = useId();
    const listboxId = id ?? `composer-trigger-${generatedId}`;
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const pointerHoveredIndexRef = useRef<number | null>(null);
    const [activeDescTruncated, setActiveDescTruncated] = useState(false);

    // Smoothly scroll highlighted option into view on keyboard navigation (not on mouse hover)
    useLayoutEffect(() => {
        if (!open) {
            return;
        }
        const hoveredIndex = pointerHoveredIndexRef.current;
        pointerHoveredIndexRef.current = null;
        const listEl = listRef.current;
        if (listEl === null) {
            return;
        }
        const activeOption = listEl.querySelector<HTMLElement>(
            `[data-trigger-index="${activeIndex}"]`,
        );
        if (
            activeOption !== null &&
            hoveredIndex !== activeIndex &&
            typeof activeOption.scrollIntoView === "function"
        ) {
            activeOption.scrollIntoView({ block: "nearest" });
        }

        const descEl = activeOption?.querySelector<HTMLElement>(".trigger-item-desc") ?? null;
        if (descEl !== null) {
            const isOverflowing =
                descEl.clientWidth > 0
                    ? descEl.scrollWidth > descEl.clientWidth + 1
                    : (items[activeIndex]?.description.length ?? 0) > 64;
            setActiveDescTruncated(isOverflowing);
        } else {
            setActiveDescTruncated(false);
        }
    }, [open, activeIndex, items]);

    // Capture-phase outside pointerdown dismissal
    useEffect(() => {
        if (!open || onDismiss === undefined) {
            return undefined;
        }
        const handleOutsidePointerDown = (event: PointerEvent): void => {
            const path = event.composedPath();
            const popoverEl = popoverRef.current;
            const anchorEl = anchorRef?.current ?? null;
            if (
                (popoverEl !== null && path.includes(popoverEl)) ||
                (anchorEl !== null && path.includes(anchorEl))
            ) {
                return;
            }
            onDismiss();
        };
        document.addEventListener("pointerdown", handleOutsidePointerDown, { capture: true });
        return () => {
            document.removeEventListener("pointerdown", handleOutsidePointerDown, {
                capture: true,
            });
        };
    }, [open, anchorRef, onDismiss]);

    if (!open) {
        return null;
    }

    const displaySigil = triggerChar ?? kind;
    const headerLabel =
        kind === "/" ? "Commands" : kind === "$" ? "DevShell Skills" : "Workspace Files";
    const activeItem = items[activeIndex];

    return (
        <div
            ref={popoverRef}
            id={listboxId}
            className="trigger-popover"
            role="listbox"
            aria-label={headerLabel}
            data-testid="composer-trigger-popover"
        >
            <div className="trigger-popover-header">
                <span>{headerLabel}</span>
                <span className="trigger-popover-header-meta">
                    {items.length > 0 ? (
                        <span className="trigger-popover-count tabular-nums">{items.length}</span>
                    ) : null}
                    {query.length > 0 ? (
                        <span className="mono">{`${displaySigil}${query}`}</span>
                    ) : null}
                </span>
            </div>

            <div ref={listRef} className="trigger-popover-list">
                {loading && items.length === 0 ? (
                    <div className="trigger-popover-empty">Searching files...</div>
                ) : items.length === 0 ? (
                    <div className="trigger-popover-empty">
                        No matching {headerLabel.toLowerCase()}.
                    </div>
                ) : (
                    items.map((item, idx) => {
                        const active = idx === activeIndex;
                        const badgeClass =
                            item.sourceBadge !== undefined
                                ? `trigger-source-badge trigger-source-badge--${item.sourceBadge.toLowerCase()}`
                                : "";
                        return (
                            <button
                                key={item.id}
                                id={`${listboxId}-opt-${idx}`}
                                type="button"
                                role="option"
                                aria-selected={active}
                                data-trigger-index={idx}
                                title={item.description}
                                className={`trigger-item${active ? " trigger-item--active" : ""}`}
                                onMouseEnter={() => {
                                    pointerHoveredIndexRef.current = idx;
                                    onHoverIndex(idx);
                                }}
                                onMouseDown={(event) => {
                                    event.preventDefault();
                                    onSelect(item);
                                }}
                            >
                                <span className="trigger-item-icon">
                                    {item.kind === "@" ? (
                                        <FileIcon size={13} />
                                    ) : item.kind === "$" || item.name.startsWith("/skill:") ? (
                                        <SparklesIcon size={13} />
                                    ) : (
                                        <TerminalIcon size={13} />
                                    )}
                                </span>

                                <span className="trigger-item-main">
                                    <span className="trigger-item-name mono" dir="ltr">
                                        {renderItemName(item.name)}
                                    </span>
                                    {item.argumentHint !== undefined &&
                                    item.argumentHint.trim().length > 0 ? (
                                        <span className="trigger-item-arg-hint mono" dir="ltr">
                                            {item.argumentHint}
                                        </span>
                                    ) : null}
                                </span>

                                <span className="trigger-item-trailing">
                                    <span className="trigger-item-desc" title={item.description}>
                                        {item.description}
                                    </span>
                                    {item.sourceBadge !== undefined ? (
                                        <span className={badgeClass}>{item.sourceBadge}</span>
                                    ) : null}
                                </span>
                            </button>
                        );
                    })
                )}
            </div>

            {activeDescTruncated &&
            activeItem !== undefined &&
            activeItem.description.trim().length > 0 ? (
                <div
                    className="trigger-popover-desc-footer"
                    data-testid="trigger-popover-desc-footer"
                >
                    {activeItem.description}
                </div>
            ) : null}
        </div>
    );
}
