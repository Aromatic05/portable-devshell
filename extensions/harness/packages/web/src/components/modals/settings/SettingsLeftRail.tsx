import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from "react";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Btn } from "../../ui/Primitives.js";
import type { SearchEntry } from "./SettingsSearchIndex.js";

export type NavItemTuple = readonly [string, string, ReactNode, number?, boolean?];
export type NavGroupDef = readonly [string, readonly NavItemTuple[]];

export const SecGroup = (p: { id?: string; title: string; children: ReactNode }) => (
    <section id={p.id} className="settings-group">
        <h3 className="settings-section-title">{p.title}</h3>
        {p.children}
    </section>
);

export const ErrBox = ({ error }: { error?: string }) =>
    error ? (
        <div className="form-error" role="alert">
            {error}
        </div>
    ) : null;

export const SpinBtn = (p: {
    busy: boolean;
    disabled?: boolean;
    size?: "xs" | "sm";
    iconSize?: number;
    label: string;
    onClick: () => void;
}) => (
    <Btn
        size={p.size}
        disabled={p.disabled ?? p.busy}
        icon={
            <Ic.RefreshIcon
                size={p.iconSize ?? 12}
                className={p.busy ? "settings-spin" : undefined}
            />
        }
        onClick={p.onClick}
    >
        {p.label}
    </Btn>
);

export function SettingsLeftRail(p: {
    open: boolean;
    navGroups: readonly NavGroupDef[];
    activeItemId: string;
    searchEntries: readonly SearchEntry[];
    backAction?: { label: string; onClick: () => void };
    mobileSearchOpen: boolean;
    onMobileSearchOpenChange: (open: boolean) => void;
    onSelectNavItem: (id: string) => void;
    onSelectSearchEntry: (entry: SearchEntry) => void;
}) {
    const { t } = useI18n();
    const { mobileSearchOpen: compactOpen, onMobileSearchOpenChange: setCompactOpen } = p;
    const [query, setQuery] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const resRefs = useRef(new Map<number, HTMLButtonElement | null>());
    const hovRef = useRef<number | null>(null);
    const rafRef = useRef<number | null>(null);

    const focusSearch = useCallback((sel: boolean) => {
        if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
        rafRef.current = window.requestAnimationFrame(() => {
            rafRef.current = null;
            inputRef.current?.focus();
            if (sel) inputRef.current?.select();
        });
    }, []);
    const clear = () => {
        setQuery("");
        setActiveIdx(0);
    };

    useEffect(
        () => () => {
            if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
        },
        [],
    );
    useEffect(() => {
        if (!p.open) clear();
    }, [p.open]);
    useEffect(() => {
        if (compactOpen) focusSearch(false);
        else clear();
    }, [compactOpen, focusSearch]);

    const isSearching = query.trim().length > 0;
    const results = useMemo(() => {
        const toks = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
        return toks.length
            ? p.searchEntries.filter((e) => {
                  const h = `${e.title} ${e.sectionLabel} ${e.keywords}`.toLowerCase();
                  return toks.every((tok) => h.includes(tok));
              })
            : [];
    }, [query, p.searchEntries]);

    useEffect(() => {
        if (activeIdx >= results.length) setActiveIdx(Math.max(0, results.length - 1));
    }, [activeIdx, results.length]);
    useLayoutEffect(() => {
        if (!p.open || !isSearching) return;
        const h = hovRef.current;
        hovRef.current = null;
        if (h !== activeIdx) resRefs.current.get(activeIdx)?.scrollIntoView?.({ block: "nearest" });
    }, [p.open, isSearching, activeIdx]);

    useEffect(() => {
        if (!p.open) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            const isFind =
                (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f";
            const isSlash = e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey;
            if (!isFind && !isSlash) return;
            const tgt = e.target;
            if (
                isSlash &&
                tgt instanceof HTMLElement &&
                (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable)
            )
                return;
            e.preventDefault();
            e.stopPropagation();
            setCompactOpen(true);
            focusSearch(true);
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [p.open, focusSearch, setCompactOpen]);

    const choose = (entry: SearchEntry) => {
        clear();
        setCompactOpen(false);
        p.onSelectSearchEntry(entry);
    };
    const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            if (query || compactOpen) {
                e.preventDefault();
                e.stopPropagation();
                if (query) clear();
                else setCompactOpen(false);
            }
            return;
        }
        if (!results.length) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx(
                (i) => (i + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length,
            );
        } else if (e.key === "Enter" && results[activeIdx]) {
            e.preventDefault();
            choose(results[activeIdx]);
        }
    };

    return (
        <nav
            className={`settings-nav${compactOpen ? " settings-nav--compact-open" : ""}`}
            aria-label={t("Settings navigation")}
            onKeyDown={(e) => {
                if (
                    e.key === "Escape" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    isSearching
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    clear();
                    inputRef.current?.focus();
                }
            }}
        >
            <button
                type="button"
                className="settings-nav-compact-search-btn"
                aria-label={t("Search settings")}
                title={t("Search settings (/)")}
                onClick={() => {
                    setCompactOpen(true);
                    focusSearch(false);
                }}
            >
                <Ic.SearchIcon size={14} />
            </button>
            <div className="settings-nav-search-box">
                <Ic.SearchIcon size={13} className="settings-nav-search-icon-inline" />
                <input
                    ref={inputRef}
                    type="text"
                    className="settings-nav-search-field"
                    aria-label={t("Search settings")}
                    placeholder={t("Search settings...")}
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setActiveIdx(0);
                    }}
                    onKeyDown={onSearchKey}
                />
                {isSearching ? (
                    <button
                        type="button"
                        className="settings-search-clear-btn"
                        aria-label={t("Clear search")}
                        onClick={() => {
                            clear();
                            inputRef.current?.focus();
                        }}
                    >
                        <Ic.XIcon size={12} />
                    </button>
                ) : (
                    <kbd className="settings-search-kbd" aria-hidden="true">
                        /
                    </kbd>
                )}
            </div>
            {isSearching ? (
                !results.length ? (
                    <p role="status" className="settings-search-empty">
                        {t("No settings found")}
                    </p>
                ) : (
                    <div
                        className="settings-search-results"
                        role="listbox"
                        aria-label={t("Settings search results")}
                    >
                        {results.map((e, i) => (
                            <button
                                key={e.id}
                                ref={(el) => {
                                    resRefs.current.set(i, el);
                                }}
                                type="button"
                                role="option"
                                aria-selected={i === activeIdx}
                                className={`settings-search-result${i === activeIdx ? " settings-search-result--active" : ""}`}
                                onMouseEnter={() => {
                                    hovRef.current = i;
                                    setActiveIdx(i);
                                }}
                                onClick={() => choose(e)}
                            >
                                <span className="settings-search-result-title">{e.title}</span>
                                <span className="settings-search-result-meta">
                                    {e.sectionLabel}
                                </span>
                            </button>
                        ))}
                    </div>
                )
            ) : (
                <div className="settings-nav-groups" role="tablist" aria-orientation="vertical">
                    {p.backAction && (
                        <button
                            type="button"
                            className="settings-nav-back-btn"
                            title={p.backAction.label}
                            onClick={() => {
                                setCompactOpen(false);
                                p.backAction!.onClick();
                            }}
                        >
                            <Ic.GlobeIcon size={14} />
                            <span className="settings-nav-item-label">{p.backAction.label}</span>
                        </button>
                    )}
                    {p.navGroups.map(([gLabel, items]) => (
                        <div key={gLabel} className="settings-nav-group">
                            <h3 className="settings-nav-group-label">{gLabel}</h3>
                            {items.map(([id, label, icon, count, danger]) => (
                                <button
                                    key={id}
                                    type="button"
                                    role="tab"
                                    aria-selected={p.activeItemId === id}
                                    title={label}
                                    className={`settings-nav-item${p.activeItemId === id ? " settings-nav-item--active" : ""}${danger ? " settings-nav-item--danger" : ""}`}
                                    onClick={() => {
                                        setCompactOpen(false);
                                        p.onSelectNavItem(id);
                                    }}
                                >
                                    {icon}
                                    <span className="settings-nav-item-label">{label}</span>
                                    {count ? (
                                        <span
                                            className="settings-nav-item-count"
                                            aria-hidden="true"
                                        >
                                            {count}
                                        </span>
                                    ) : null}
                                </button>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </nav>
    );
}
