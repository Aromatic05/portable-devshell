import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TriggerChar, TriggerSourceGroup } from "../../lib/composerTrigger.js";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";

export type TriggerKind = "/" | "$" | "@";
export type TriggerSourceBadge =
    "Harness" | "Provider" | "Repo" | "Project" | "Personal" | "System" | "Plugin";
export type TriggerAction =
    | "compact"
    | "handoff"
    | "diff"
    | "memory"
    | "rollback"
    | "settings"
    | "model"
    | "plan"
    | "clear"
    | "fork"
    | "usage"
    | "side"
    | "btw"
    | "settle"
    | "snooze"
    | "title";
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
    const { t } = useI18n();
    const genId = useId();
    const listboxId = id ?? `composer-trigger-${genId}`;
    const popRef = useRef<HTMLDivElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const hovRef = useRef<number | null>(null);
    const [truncated, setTruncated] = useState(false);

    useLayoutEffect(() => {
        if (!open) return;
        const h = hovRef.current;
        hovRef.current = null;
        const opt = listRef.current?.querySelector<HTMLElement>(
            `[data-trigger-index="${activeIndex}"]`,
        );
        if (opt && h !== activeIndex) opt.scrollIntoView?.({ block: "nearest" });
        const desc = opt?.querySelector<HTMLElement>(".trigger-item-desc");
        setTruncated(
            desc
                ? desc.clientWidth > 0
                    ? desc.scrollWidth > desc.clientWidth + 1
                    : (items[activeIndex]?.description.length ?? 0) > 64
                : false,
        );
    }, [open, activeIndex, items]);

    useEffect(() => {
        if (!open || !onDismiss) return undefined;
        const onDown = (e: PointerEvent) => {
            const path = e.composedPath();
            if (
                !(popRef.current && path.includes(popRef.current)) &&
                !(anchorRef?.current && path.includes(anchorRef.current))
            )
                onDismiss();
        };
        document.addEventListener("pointerdown", onDown, { capture: true });
        return () => document.removeEventListener("pointerdown", onDown, { capture: true });
    }, [open, anchorRef, onDismiss]);

    if (!open) return null;
    const rawHeader =
        kind === "/" ? "Commands" : kind === "$" ? "DevShell Skills" : "Workspace Files";
    const header = t(rawHeader);
    const active = items[activeIndex];

    return (
        <div
            ref={popRef}
            id={listboxId}
            className="trigger-popover"
            role="listbox"
            aria-label={header}
            data-testid="composer-trigger-popover"
        >
            <div className="trigger-popover-header">
                <span>{header}</span>
                <span className="trigger-popover-header-meta">
                    {items.length > 0 && (
                        <span className="trigger-popover-count tabular-nums">{items.length}</span>
                    )}
                    {query.length > 0 && (
                        <span className="mono">{`${triggerChar ?? kind}${query}`}</span>
                    )}
                </span>
            </div>
            <div ref={listRef} className="trigger-popover-list">
                {!items.length ? (
                    <div className="trigger-popover-empty">
                        {loading
                            ? t("Searching files...")
                            : t(`No matching ${rawHeader.toLowerCase()}.`)}
                    </div>
                ) : (
                    items.map((item, idx) => (
                        <button
                            key={item.id}
                            id={`${listboxId}-opt-${idx}`}
                            type="button"
                            role="option"
                            aria-selected={idx === activeIndex}
                            data-trigger-index={idx}
                            title={item.description}
                            className={`trigger-item${idx === activeIndex ? " trigger-item--active" : ""}`}
                            onMouseEnter={() => {
                                hovRef.current = idx;
                                onHoverIndex(idx);
                            }}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                onSelect(item);
                            }}
                        >
                            <span className="trigger-item-icon">
                                {item.kind === "@" ? (
                                    <Ic.FileIcon size={13} />
                                ) : item.kind === "$" || item.name.startsWith("/skill:") ? (
                                    <Ic.SparklesIcon size={13} />
                                ) : (
                                    <Ic.TerminalIcon size={13} />
                                )}
                            </span>
                            <span className="trigger-item-main">
                                <span className="trigger-item-name mono" dir="ltr">
                                    {item.name.startsWith("/skill:") ? (
                                        <>
                                            <span className="trigger-item-prefix">/skill:</span>
                                            <span>{item.name.slice(7)}</span>
                                        </>
                                    ) : (
                                        item.name
                                    )}
                                </span>
                                {item.argumentHint?.trim() && (
                                    <span className="trigger-item-arg-hint mono" dir="ltr">
                                        {item.argumentHint}
                                    </span>
                                )}
                            </span>
                            <span className="trigger-item-trailing">
                                <span className="trigger-item-desc" title={item.description}>
                                    {item.description}
                                </span>
                                {item.sourceBadge && (
                                    <span
                                        className={`trigger-source-badge trigger-source-badge--${item.sourceBadge.toLowerCase()}`}
                                    >
                                        {t(item.sourceBadge)}
                                    </span>
                                )}
                            </span>
                        </button>
                    ))
                )}
            </div>
            {truncated && active?.description.trim() && (
                <div
                    className="trigger-popover-desc-footer"
                    data-testid="trigger-popover-desc-footer"
                >
                    {active.description}
                </div>
            )}
        </div>
    );
}
