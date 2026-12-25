import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import "../../styles/settings.css";
import { CheckIcon, ChevronDownIcon, SearchIcon, XIcon } from "./Icons.js";

export interface PopoverMenuOption {
    value: string;
    label: string;
    description?: string;
    icon?: ReactNode;
    disabled?: boolean;
}

export interface PopoverMenuProps {
    value: string;
    options: readonly PopoverMenuOption[];
    onChange: (value: string) => void;
    placeholder?: string;
    ariaLabel: string;
    id?: string;
    disabled?: boolean;
    size?: "sm" | "md";
    placement?: "bottom" | "top";
    align?: "left" | "right";
    className?: string;
    triggerContent?: ReactNode;
    searchable?: boolean;
    searchPlaceholder?: string;
}

interface FloatingCoords {
    top: number;
    left: number;
    minWidth: number;
    maxWidth: number;
    maxHeight: number;
    actualPlacement: "bottom" | "top";
}

const VIEWPORT_MARGIN = 8;
const PANEL_GAP = 4;
const MAX_PANEL_HEIGHT = 280;
const MIN_PANEL_WIDTH = 160;
const MAX_PANEL_WIDTH = 340;

function findFirstEnabledIndex(options: readonly PopoverMenuOption[]): number {
    const idx = options.findIndex((opt) => opt.disabled !== true);
    return idx >= 0 ? idx : 0;
}

function findNextEnabledIndex(
    options: readonly PopoverMenuOption[],
    currentIdx: number,
    delta: 1 | -1,
): number {
    if (options.length === 0) {
        return 0;
    }
    for (let step = 1; step <= options.length; step += 1) {
        const candidate = (currentIdx + delta * step + options.length) % options.length;
        if (options[candidate]?.disabled !== true) {
            return candidate;
        }
    }
    return currentIdx;
}

export function PopoverMenu({
    value,
    options,
    onChange,
    placeholder = "Select...",
    ariaLabel,
    id,
    disabled = false,
    size = "sm",
    placement = "bottom",
    align = "left",
    className,
    triggerContent,
    searchable,
    searchPlaceholder = "Filter...",
}: PopoverMenuProps) {
    const [open, setOpen] = useState(false);
    const [activeIdx, setActiveIdx] = useState(0);
    const [searchQuery, setSearchQuery] = useState("");
    const [coords, setCoords] = useState<FloatingCoords | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map());
    const pointerHoverIdxRef = useRef<number | null>(null);
    const optionsRef = useRef(options);
    optionsRef.current = options;
    const valueRef = useRef(value);
    valueRef.current = value;

    const isSearchable = searchable ?? options.length > 7;
    const selected = options.find((opt) => opt.value === value);

    const filteredOptions = useMemo(() => {
        if (!isSearchable) {
            return options;
        }
        const needle = searchQuery.trim().toLowerCase();
        if (needle.length === 0) {
            return options;
        }
        return options.filter((opt) =>
            `${opt.label} ${opt.description ?? ""} ${opt.value}`.toLowerCase().includes(needle),
        );
    }, [isSearchable, options, searchQuery]);

    const updatePosition = useCallback((): void => {
        const trigger = triggerRef.current;
        if (trigger === null || typeof window === "undefined") {
            return;
        }
        const rect = trigger.getBoundingClientRect();
        const vw = window.innerWidth || 1024;
        const vh = window.innerHeight || 768;

        const minWidth = Math.max(rect.width, MIN_PANEL_WIDTH);
        const maxWidth = Math.min(Math.max(rect.width, MAX_PANEL_WIDTH), vw - VIEWPORT_MARGIN * 2);
        const measuredWidth = panelRef.current?.offsetWidth ?? minWidth;
        const effectiveWidth = Math.min(Math.max(measuredWidth, minWidth), maxWidth);

        const estimatedHeight = Math.min(
            MAX_PANEL_HEIGHT,
            panelRef.current?.offsetHeight ??
                filteredOptions.length * 36 + (isSearchable ? 44 : 10),
        );

        const spaceBelow = Math.max(0, vh - rect.bottom - VIEWPORT_MARGIN - PANEL_GAP);
        const spaceAbove = Math.max(0, rect.top - VIEWPORT_MARGIN - PANEL_GAP);

        let actualPlacement: "bottom" | "top" = placement;
        if (
            placement === "bottom" &&
            spaceBelow < Math.min(estimatedHeight, 200) &&
            spaceAbove > spaceBelow
        ) {
            actualPlacement = "top";
        } else if (
            placement === "top" &&
            spaceAbove < Math.min(estimatedHeight, 200) &&
            spaceBelow > spaceAbove
        ) {
            actualPlacement = "bottom";
        }

        const availableVertical = actualPlacement === "bottom" ? spaceBelow : spaceAbove;
        const maxHeight = Math.max(120, Math.min(MAX_PANEL_HEIGHT, availableVertical));
        const renderedHeight = Math.min(estimatedHeight, maxHeight);

        let top =
            actualPlacement === "bottom"
                ? rect.bottom + PANEL_GAP
                : Math.max(VIEWPORT_MARGIN, rect.top - PANEL_GAP - renderedHeight);
        top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - VIEWPORT_MARGIN - 40));

        let left = align === "right" ? rect.right - effectiveWidth : rect.left;
        left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - effectiveWidth - VIEWPORT_MARGIN));

        setCoords((prev) => {
            if (
                prev !== null &&
                prev.top === top &&
                prev.left === left &&
                prev.minWidth === minWidth &&
                prev.maxWidth === maxWidth &&
                prev.maxHeight === maxHeight &&
                prev.actualPlacement === actualPlacement
            ) {
                return prev;
            }
            return {
                top,
                left,
                minWidth,
                maxWidth,
                maxHeight,
                actualPlacement,
            };
        });
    }, [align, filteredOptions.length, isSearchable, placement]);

    useLayoutEffect(() => {
        if (!open) {
            setCoords((prev) => (prev === null ? prev : null));
            return undefined;
        }
        updatePosition();
        const rafId = window.requestAnimationFrame(updatePosition);
        window.addEventListener("resize", updatePosition);
        window.addEventListener("scroll", updatePosition, true);
        return () => {
            window.cancelAnimationFrame(rafId);
            window.removeEventListener("resize", updatePosition);
            window.removeEventListener("scroll", updatePosition, true);
        };
    }, [open, updatePosition]);

    useEffect(() => {
        if (!open) {
            setSearchQuery("");
            return undefined;
        }
        const selectedIdx = optionsRef.current.findIndex(
            (opt) => opt.value === valueRef.current && opt.disabled !== true,
        );
        setActiveIdx(selectedIdx >= 0 ? selectedIdx : findFirstEnabledIndex(optionsRef.current));
        if (isSearchable) {
            const rafId = window.requestAnimationFrame(() => {
                searchInputRef.current?.focus({ preventScroll: true });
            });
            return () => window.cancelAnimationFrame(rafId);
        }
        return undefined;
    }, [open, isSearchable]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutside = (event: MouseEvent): void => {
            const target = event.target as Node | null;
            if (
                target !== null &&
                !containerRef.current?.contains(target) &&
                !panelRef.current?.contains(target)
            ) {
                setOpen(false);
            }
        };
        const handleEscCapture = (event: globalThis.KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (searchQuery.length > 0) {
                    setSearchQuery("");
                    setActiveIdx(0);
                    return;
                }
                setOpen(false);
                triggerRef.current?.focus({ preventScroll: true });
            }
        };
        window.addEventListener("mousedown", handleOutside);
        window.addEventListener("keydown", handleEscCapture, true);
        return () => {
            window.removeEventListener("mousedown", handleOutside);
            window.removeEventListener("keydown", handleEscCapture, true);
        };
    }, [open, searchQuery]);

    useEffect(() => {
        if (filteredOptions.length === 0) {
            setActiveIdx(0);
            return;
        }
        if (activeIdx >= filteredOptions.length || filteredOptions[activeIdx]?.disabled === true) {
            setActiveIdx(findFirstEnabledIndex(filteredOptions));
        }
    }, [activeIdx, filteredOptions]);

    useLayoutEffect(() => {
        if (!open) {
            return;
        }
        const hovered = pointerHoverIdxRef.current;
        pointerHoverIdxRef.current = null;
        if (hovered === activeIdx) {
            return;
        }
        const el = itemRefs.current.get(activeIdx);
        if (el !== null && el !== undefined && typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "nearest" });
        }
    }, [open, activeIdx]);

    const commitOption = (option: PopoverMenuOption | undefined): void => {
        if (option !== undefined && option.disabled !== true) {
            onChange(option.value);
            setOpen(false);
            triggerRef.current?.focus({ preventScroll: true });
        }
    };

    const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (disabled || event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (!open) {
            if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setOpen(true);
            }
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (filteredOptions.length > 0) {
                setActiveIdx((prev) => findNextEnabledIndex(filteredOptions, prev, 1));
            }
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (filteredOptions.length > 0) {
                setActiveIdx((prev) => findNextEnabledIndex(filteredOptions, prev, -1));
            }
        } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            commitOption(filteredOptions[activeIdx]);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
        }
    };

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (filteredOptions.length > 0) {
                setActiveIdx((prev) => findNextEnabledIndex(filteredOptions, prev, 1));
            }
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (filteredOptions.length > 0) {
                setActiveIdx((prev) => findNextEnabledIndex(filteredOptions, prev, -1));
            }
        } else if (event.key === "Enter") {
            event.preventDefault();
            commitOption(filteredOptions[activeIdx]);
        }
    };

    const floatingStyle: CSSProperties =
        coords !== null
            ? {
                  position: "fixed",
                  top: coords.top,
                  left: coords.left,
                  minWidth: coords.minWidth,
                  maxWidth: coords.maxWidth,
                  maxHeight: coords.maxHeight,
                  zIndex: 220,
              }
            : {
                  position: "fixed",
                  top: 0,
                  left: 0,
                  visibility: "hidden",
                  zIndex: 220,
              };

    const panel = open ? (
        <div
            ref={panelRef}
            role="listbox"
            aria-label={ariaLabel}
            style={floatingStyle}
            className={`popover-menu-panel popover-menu-panel--portaled popover-menu-panel--${coords?.actualPlacement ?? placement}`}
        >
            {isSearchable ? (
                <div className="popover-menu-search">
                    <SearchIcon size={12} className="popover-menu-search-icon" />
                    <input
                        ref={searchInputRef}
                        type="text"
                        className="popover-menu-search-input"
                        aria-label={`Filter ${ariaLabel}`}
                        placeholder={searchPlaceholder}
                        value={searchQuery}
                        onChange={(e) => {
                            setSearchQuery(e.target.value);
                            setActiveIdx(0);
                        }}
                        onKeyDown={handleSearchKeyDown}
                    />
                    {searchQuery.length > 0 ? (
                        <button
                            type="button"
                            className="popover-menu-search-clear"
                            aria-label="Clear filter"
                            onClick={() => {
                                setSearchQuery("");
                                setActiveIdx(0);
                                searchInputRef.current?.focus({ preventScroll: true });
                            }}
                        >
                            <XIcon size={11} />
                        </button>
                    ) : null}
                </div>
            ) : null}
            <div className="popover-menu-items">
                {filteredOptions.length === 0 ? (
                    <div className="popover-menu-empty" role="status">
                        No matches
                    </div>
                ) : (
                    filteredOptions.map((option, idx) => {
                        const isSelected = option.value === value;
                        const isFocused = idx === activeIdx;
                        return (
                            <button
                                key={option.value}
                                ref={(el) => {
                                    itemRefs.current.set(idx, el);
                                }}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                disabled={option.disabled}
                                className={`popover-menu-item${isSelected ? " popover-menu-item--selected" : ""}${isFocused && option.disabled !== true ? " popover-menu-item--focused" : ""}`}
                                onMouseEnter={() => {
                                    if (option.disabled !== true) {
                                        pointerHoverIdxRef.current = idx;
                                        setActiveIdx(idx);
                                    }
                                }}
                                onClick={() => commitOption(option)}
                            >
                                {option.icon !== undefined ? (
                                    <span className="popover-menu-item-icon">{option.icon}</span>
                                ) : null}
                                <span className="popover-menu-item-copy">
                                    <span className="popover-menu-item-label">{option.label}</span>
                                    {option.description !== undefined ? (
                                        <span className="popover-menu-item-desc">
                                            {option.description}
                                        </span>
                                    ) : null}
                                </span>
                                <span className="popover-menu-item-check">
                                    {isSelected ? <CheckIcon size={13} /> : null}
                                </span>
                            </button>
                        );
                    })
                )}
            </div>
        </div>
    ) : null;

    return (
        <div
            ref={containerRef}
            className={`popover-menu-wrap${className !== undefined ? ` ${className}` : ""}`}
        >
            <button
                ref={triggerRef}
                id={id}
                type="button"
                role="combobox"
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label={ariaLabel}
                disabled={disabled}
                className={`popover-menu-trigger popover-menu-trigger--${size}`}
                onClick={() => setOpen((prev) => !prev)}
                onKeyDown={handleTriggerKeyDown}
            >
                {triggerContent !== undefined ? (
                    triggerContent
                ) : (
                    <>
                        <span className="popover-menu-value">
                            {selected?.icon !== undefined ? (
                                <span className="popover-menu-icon">{selected.icon}</span>
                            ) : null}
                            <span className="popover-menu-label">
                                {selected?.label ?? placeholder}
                            </span>
                        </span>
                        <ChevronDownIcon
                            size={13}
                            className={`popover-menu-chevron${open ? " popover-menu-chevron--open" : ""}`}
                        />
                    </>
                )}
            </button>

            {panel !== null && typeof document !== "undefined"
                ? createPortal(panel, document.body)
                : panel}
        </div>
    );
}
