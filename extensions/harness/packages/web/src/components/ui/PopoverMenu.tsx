import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CheckIcon, ChevronDownIcon } from "./Icons.js";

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
}: PopoverMenuProps) {
    const [open, setOpen] = useState(false);
    const [activeIdx, setActiveIdx] = useState(0);
    const containerRef = useRef<HTMLDivElement | null>(null);

    const selected = options.find((opt) => opt.value === value);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const currentIdx = Math.max(
            0,
            options.findIndex((opt) => opt.value === value),
        );
        setActiveIdx(currentIdx);

        const handleOutside = (event: MouseEvent): void => {
            if (
                containerRef.current !== null &&
                !containerRef.current.contains(event.target as Node)
            ) {
                setOpen(false);
            }
        };
        const handleEsc = (event: globalThis.KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                setOpen(false);
            }
        };
        window.addEventListener("mousedown", handleOutside);
        window.addEventListener("keydown", handleEsc);
        return () => {
            window.removeEventListener("mousedown", handleOutside);
            window.removeEventListener("keydown", handleEsc);
        };
    }, [open, options, value]);

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (disabled) {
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
            setActiveIdx((prev) => (prev + 1) % Math.max(1, options.length));
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIdx((prev) => (prev - 1 + options.length) % Math.max(1, options.length));
        } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            const chosen = options[activeIdx];
            if (chosen !== undefined && chosen.disabled !== true) {
                onChange(chosen.value);
                setOpen(false);
            }
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
        }
    };

    return (
        <div
            ref={containerRef}
            className={`popover-menu-wrap${className !== undefined ? ` ${className}` : ""}`}
        >
            <button
                id={id}
                type="button"
                role="combobox"
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label={ariaLabel}
                disabled={disabled}
                className={`popover-menu-trigger popover-menu-trigger--${size}`}
                onClick={() => setOpen((prev) => !prev)}
                onKeyDown={handleKeyDown}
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

            {open ? (
                <div
                    role="listbox"
                    aria-label={ariaLabel}
                    className={`popover-menu-panel popover-menu-panel--${placement} popover-menu-panel--${align}`}
                >
                    {options.map((option, idx) => {
                        const isSelected = option.value === value;
                        const isFocused = idx === activeIdx;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                disabled={option.disabled}
                                className={`popover-menu-item${isSelected ? " popover-menu-item--selected" : ""}${isFocused ? " popover-menu-item--focused" : ""}`}
                                onMouseEnter={() => setActiveIdx(idx)}
                                onClick={() => {
                                    if (option.disabled !== true) {
                                        onChange(option.value);
                                        setOpen(false);
                                    }
                                }}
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
                    })}
                </div>
            ) : null}
        </div>
    );
}
