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
import { useI18n } from "../../lib/i18n.js";
import "../../styles/settings.css";
import * as Ic from "./Icons.js";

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
interface Coords {
    top: number;
    left: number;
    minWidth: number;
    maxWidth: number;
    maxHeight: number;
    actualPlacement: "bottom" | "top";
}

const firstEnabled = (o: readonly PopoverMenuOption[]) =>
    Math.max(
        0,
        o.findIndex((x) => !x.disabled),
    );
const nextEnabled = (o: readonly PopoverMenuOption[], cur: number, d: 1 | -1) => {
    for (let s = 1; s <= o.length; s += 1) {
        const i = (cur + d * s + o.length) % o.length;
        if (!o[i]?.disabled) return i;
    }
    return cur;
};

export function PopoverMenu({
    value,
    options,
    onChange,
    placeholder,
    ariaLabel,
    id,
    disabled = false,
    size = "sm",
    placement = "bottom",
    align = "left",
    className,
    triggerContent,
    searchable,
    searchPlaceholder,
}: PopoverMenuProps) {
    const { t } = useI18n();
    const effPlaceholder = placeholder ?? t("Select...");
    const effSearchPlaceholder = searchPlaceholder ?? t("Filter...");
    const [open, setOpen] = useState(false);
    const [activeIdx, setActiveIdx] = useState(0);
    const [query, setQuery] = useState("");
    const [coords, setCoords] = useState<Coords | null>(null);
    const cRef = useRef<HTMLDivElement | null>(null);
    const tRef = useRef<HTMLButtonElement | null>(null);
    const pRef = useRef<HTMLDivElement | null>(null);
    const sRef = useRef<HTMLInputElement | null>(null);
    const iRefs = useRef(new Map<number, HTMLButtonElement | null>());
    const hovRef = useRef<number | null>(null);
    const optsRef = useRef(options);
    optsRef.current = options;
    const valRef = useRef(value);
    valRef.current = value;

    const isSearch = searchable ?? options.length > 7;
    const selected = options.find((o) => o.value === value);
    const filtered = useMemo(() => {
        const q = isSearch ? query.trim().toLowerCase() : "";
        return q
            ? options.filter((o) =>
                  `${o.label} ${o.description ?? ""} ${o.value}`.toLowerCase().includes(q),
              )
            : options;
    }, [isSearch, options, query]);

    const updatePos = useCallback(() => {
        const trig = tRef.current;
        if (!trig || typeof window === "undefined") return;
        const r = trig.getBoundingClientRect(),
            vw = window.innerWidth || 1024,
            vh = window.innerHeight || 768;
        const minWidth = Math.max(r.width, 160),
            maxWidth = Math.min(Math.max(r.width, 340), vw - 16);
        const effW = Math.min(Math.max(pRef.current?.offsetWidth ?? minWidth, minWidth), maxWidth);
        const estH = Math.min(
            280,
            pRef.current?.offsetHeight ?? filtered.length * 36 + (isSearch ? 44 : 10),
        );
        const below = Math.max(0, vh - r.bottom - 12),
            above = Math.max(0, r.top - 12);
        let actual: "bottom" | "top" = placement;
        if (placement === "bottom" && below < Math.min(estH, 200) && above > below) actual = "top";
        else if (placement === "top" && above < Math.min(estH, 200) && below > above)
            actual = "bottom";
        const maxHeight = Math.max(120, Math.min(280, actual === "bottom" ? below : above));
        const top = Math.max(
            8,
            Math.min(
                actual === "bottom"
                    ? r.bottom + 4
                    : Math.max(8, r.top - 4 - Math.min(estH, maxHeight)),
                vh - 48,
            ),
        );
        const left = Math.max(
            8,
            Math.min(align === "right" ? r.right - effW : r.left, vw - effW - 8),
        );
        setCoords((p) =>
            p &&
            p.top === top &&
            p.left === left &&
            p.minWidth === minWidth &&
            p.maxWidth === maxWidth &&
            p.maxHeight === maxHeight &&
            p.actualPlacement === actual
                ? p
                : { top, left, minWidth, maxWidth, maxHeight, actualPlacement: actual },
        );
    }, [align, filtered.length, isSearch, placement]);

    useLayoutEffect(() => {
        if (!open) {
            setCoords((p) => (p ? null : p));
            return undefined;
        }
        updatePos();
        const raf = window.requestAnimationFrame(updatePos);
        window.addEventListener("resize", updatePos);
        window.addEventListener("scroll", updatePos, true);
        return () => {
            window.cancelAnimationFrame(raf);
            window.removeEventListener("resize", updatePos);
            window.removeEventListener("scroll", updatePos, true);
        };
    }, [open, updatePos]);

    useEffect(() => {
        if (!open) {
            setQuery("");
            return undefined;
        }
        const idx = optsRef.current.findIndex((o) => o.value === valRef.current && !o.disabled);
        setActiveIdx(idx >= 0 ? idx : firstEnabled(optsRef.current));
        if (!isSearch) return undefined;
        const raf = window.requestAnimationFrame(() =>
            sRef.current?.focus({ preventScroll: true }),
        );
        return () => window.cancelAnimationFrame(raf);
    }, [open, isSearch]);

    useEffect(() => {
        if (!open) return undefined;
        const onOut = (e: MouseEvent) => {
            const t = e.target as Node | null;
            if (t && !cRef.current?.contains(t) && !pRef.current?.contains(t)) setOpen(false);
        };
        const onEsc = (e: globalThis.KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229 || e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            if (query) {
                setQuery("");
                setActiveIdx(0);
            } else {
                setOpen(false);
                tRef.current?.focus({ preventScroll: true });
            }
        };
        window.addEventListener("mousedown", onOut);
        window.addEventListener("keydown", onEsc, true);
        return () => {
            window.removeEventListener("mousedown", onOut);
            window.removeEventListener("keydown", onEsc, true);
        };
    }, [open, query]);

    useEffect(() => {
        if (!filtered.length) setActiveIdx(0);
        else if (activeIdx >= filtered.length || filtered[activeIdx]?.disabled)
            setActiveIdx(firstEnabled(filtered));
    }, [activeIdx, filtered]);

    useLayoutEffect(() => {
        if (!open) return;
        const h = hovRef.current;
        hovRef.current = null;
        if (h !== activeIdx) iRefs.current.get(activeIdx)?.scrollIntoView?.({ block: "nearest" });
    }, [open, activeIdx]);

    const commit = (opt?: PopoverMenuOption) => {
        if (opt && !opt.disabled) {
            onChange(opt.value);
            setOpen(false);
            tRef.current?.focus({ preventScroll: true });
        }
    };
    const onNav = (e: KeyboardEvent, allowSpace: boolean) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (filtered.length)
                setActiveIdx((p) => nextEnabled(filtered, p, e.key === "ArrowDown" ? 1 : -1));
        } else if (e.key === "Enter" || (allowSpace && e.key === " ")) {
            e.preventDefault();
            commit(filtered[activeIdx]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
        }
    };

    const style: CSSProperties = coords
        ? {
              position: "fixed",
              top: coords.top,
              left: coords.left,
              minWidth: coords.minWidth,
              maxWidth: coords.maxWidth,
              maxHeight: coords.maxHeight,
              zIndex: 220,
          }
        : { position: "fixed", top: 0, left: 0, visibility: "hidden", zIndex: 220 };

    const panel = open ? (
        <div
            ref={pRef}
            role="listbox"
            aria-label={ariaLabel}
            style={style}
            className={`popover-menu-panel popover-menu-panel--portaled popover-menu-panel--${coords?.actualPlacement ?? placement}`}
        >
            {isSearch && (
                <div className="popover-menu-search">
                    <Ic.SearchIcon size={12} className="popover-menu-search-icon" />
                    <input
                        ref={sRef}
                        type="text"
                        className="popover-menu-search-input"
                        aria-label={`Filter ${ariaLabel}`}
                        placeholder={effSearchPlaceholder}
                        value={query}
                        onChange={(e) => {
                            setQuery(e.target.value);
                            setActiveIdx(0);
                        }}
                        onKeyDown={(e) => onNav(e, false)}
                    />
                    {query && (
                        <button
                            type="button"
                            className="popover-menu-search-clear"
                            aria-label={t("Clear filter")}
                            onClick={() => {
                                setQuery("");
                                setActiveIdx(0);
                                sRef.current?.focus({ preventScroll: true });
                            }}
                        >
                            <Ic.XIcon size={11} />
                        </button>
                    )}
                </div>
            )}
            <div className="popover-menu-items">
                {!filtered.length ? (
                    <div className="popover-menu-empty" role="status">
                        {t("No matches")}
                    </div>
                ) : (
                    filtered.map((opt, idx) => {
                        const sel = opt.value === value;
                        return (
                            <button
                                key={opt.value}
                                ref={(el) => {
                                    iRefs.current.set(idx, el);
                                }}
                                type="button"
                                role="option"
                                aria-selected={sel}
                                disabled={opt.disabled}
                                className={`popover-menu-item${sel ? " popover-menu-item--selected" : ""}${idx === activeIdx && !opt.disabled ? " popover-menu-item--focused" : ""}`}
                                onMouseEnter={() => {
                                    if (!opt.disabled) {
                                        hovRef.current = idx;
                                        setActiveIdx(idx);
                                    }
                                }}
                                onClick={() => commit(opt)}
                            >
                                {opt.icon && (
                                    <span className="popover-menu-item-icon">{opt.icon}</span>
                                )}
                                <span className="popover-menu-item-copy">
                                    <span className="popover-menu-item-label">{opt.label}</span>
                                    {opt.description && (
                                        <span className="popover-menu-item-desc">
                                            {opt.description}
                                        </span>
                                    )}
                                </span>
                                <span className="popover-menu-item-check">
                                    {sel && <Ic.CheckIcon size={13} />}
                                </span>
                            </button>
                        );
                    })
                )}
            </div>
        </div>
    ) : null;

    return (
        <div ref={cRef} className={`popover-menu-wrap${className ? ` ${className}` : ""}`}>
            <button
                ref={tRef}
                id={id}
                type="button"
                role="combobox"
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label={ariaLabel}
                disabled={disabled}
                className={`popover-menu-trigger popover-menu-trigger--${size}`}
                onClick={() => setOpen((p) => !p)}
                onKeyDown={(e) => {
                    if (disabled || e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (!open) {
                        if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setOpen(true);
                        }
                        return;
                    }
                    onNav(e, true);
                }}
            >
                {triggerContent ?? (
                    <>
                        <span className="popover-menu-value">
                            {selected?.icon && (
                                <span className="popover-menu-icon">{selected.icon}</span>
                            )}
                            <span className="popover-menu-label">
                                {selected?.label ?? effPlaceholder}
                            </span>
                        </span>
                        <Ic.ChevronDownIcon
                            size={13}
                            className={`popover-menu-chevron${open ? " popover-menu-chevron--open" : ""}`}
                        />
                    </>
                )}
            </button>
            {panel && typeof document !== "undefined" ? createPortal(panel, document.body) : panel}
        </div>
    );
}
