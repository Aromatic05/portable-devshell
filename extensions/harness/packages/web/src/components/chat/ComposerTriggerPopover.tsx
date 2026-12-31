import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import { FileIcon, SparklesIcon, TerminalIcon } from "../ui/Icons.js";
import { useDismissible } from "../ui/Popover.js";
import styles from "../../styles/Chat.module.css";

export type TriggerKind = "/" | "$" | "@";
export type TriggerChar = "/" | "$" | ":" | "@";
export type TriggerSourceBadge =
    "Harness" | "Provider" | "Repo" | "Project" | "Personal" | "System" | "Plugin" | "File";

export interface TriggerSuggestion {
    readonly id: string;
    readonly kind: TriggerKind;
    readonly name: string;
    readonly description: string;
    readonly insertText: string;
    readonly sourceBadge?: TriggerSourceBadge;
    readonly argumentHint?: string;
    readonly immediateCommand?: boolean;
}

export interface ComposerTriggerPopoverProps {
    readonly id?: string;
    readonly open: boolean;
    readonly kind: TriggerKind;
    readonly triggerChar?: TriggerChar;
    readonly query: string;
    readonly items: readonly TriggerSuggestion[];
    readonly activeIndex: number;
    readonly loading?: boolean;
    readonly anchorRef?: RefObject<HTMLElement | null>;
    readonly onHoverIndex: (index: number) => void;
    readonly onSelect: (item: TriggerSuggestion) => void;
    readonly onDismiss?: () => void;
}

const BADGE_CLASS: Readonly<Record<TriggerSourceBadge, string>> = {
    Harness: styles.triggerSourceBadgeHarness ?? "",
    System: styles.triggerSourceBadgeSystem ?? "",
    Provider: styles.triggerSourceBadgeProvider ?? "",
    Plugin: styles.triggerSourceBadgePlugin ?? "",
    Repo: styles.triggerSourceBadgeRepo ?? "",
    Project: styles.triggerSourceBadgeProject ?? "",
    Personal: styles.triggerSourceBadgePersonal ?? "",
    File: styles.triggerSourceBadgeFile ?? "",
};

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
    const hoverRef = useRef<number | null>(null);
    const [truncated, setTruncated] = useState(false);

    useLayoutEffect(() => {
        if (!open) return;
        const hovered = hoverRef.current;
        hoverRef.current = null;
        const opt = listRef.current?.querySelector<HTMLElement>(
            `[data-trigger-index="${activeIndex}"]`,
        );
        if (opt && hovered !== activeIndex) opt.scrollIntoView?.({ block: "nearest" });
        const desc = opt?.querySelector<HTMLElement>("[data-trigger-desc='true']");
        setTruncated(
            desc
                ? desc.clientWidth > 0
                    ? desc.scrollWidth > desc.clientWidth + 1
                    : (items[activeIndex]?.description.length ?? 0) > 64
                : false,
        );
    }, [open, activeIndex, items]);

    useDismissible(open && Boolean(onDismiss), () => onDismiss?.(), {
        ref: popRef,
        ...(anchorRef ? { extraRefs: [anchorRef] } : {}),
        event: "pointerdown",
        capture: true,
        escape: false,
    });

    if (!open) return null;

    const rawHeader =
        kind === "/" ? "Commands" : kind === "$" ? "DevShell Skills" : "Workspace Files";
    const header = t(rawHeader);
    const active = items[activeIndex];

    return (
        <div
            ref={popRef}
            id={listboxId}
            className={styles.triggerPopover}
            role="listbox"
            aria-label={header}
            data-testid="composer-trigger-popover"
        >
            <div className={styles.triggerPopoverHeader}>
                <span>{header}</span>
                <span className={styles.triggerPopoverHeaderMeta}>
                    {items.length > 0 && (
                        <span className={`${styles.triggerPopoverCount} ${styles.tabularNums}`}>
                            {items.length}
                        </span>
                    )}
                    {query.length > 0 && (
                        <span className={styles.mono}>{`${triggerChar ?? kind}${query}`}</span>
                    )}
                </span>
            </div>

            <div ref={listRef} className={styles.triggerPopoverList}>
                {items.length === 0 ? (
                    <div className={styles.triggerPopoverEmpty}>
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
                            title={t(item.description)}
                            className={`${styles.triggerItem}${idx === activeIndex ? ` ${styles.triggerItemActive}` : ""}`}
                            onMouseEnter={() => {
                                hoverRef.current = idx;
                                onHoverIndex(idx);
                            }}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                onSelect(item);
                            }}
                        >
                            <span className={styles.triggerItemIcon}>
                                {item.kind === "@" ? (
                                    <FileIcon size={13} />
                                ) : item.kind === "$" || item.name.startsWith("/skill:") ? (
                                    <SparklesIcon size={13} />
                                ) : (
                                    <TerminalIcon size={13} />
                                )}
                            </span>
                            <span className={styles.triggerItemMain}>
                                <span
                                    className={`${styles.triggerItemName} ${styles.mono}`}
                                    dir="ltr"
                                >
                                    {item.name.startsWith("/skill:") ? (
                                        <>
                                            <span className={styles.triggerItemPrefix}>
                                                /skill:
                                            </span>
                                            <span>{item.name.slice(7)}</span>
                                        </>
                                    ) : (
                                        item.name
                                    )}
                                </span>
                                {item.argumentHint?.trim() && (
                                    <span
                                        className={`${styles.triggerItemArgHint} ${styles.mono}`}
                                        dir="ltr"
                                    >
                                        {item.argumentHint}
                                    </span>
                                )}
                            </span>
                            <span className={styles.triggerItemTrailing}>
                                <span
                                    data-trigger-desc="true"
                                    className={styles.triggerItemDesc}
                                    title={t(item.description)}
                                >
                                    {t(item.description)}
                                </span>
                                {item.sourceBadge && (
                                    <span
                                        className={`${styles.triggerSourceBadge} ${BADGE_CLASS[item.sourceBadge]}`}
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
                    className={styles.triggerPopoverDescFooter}
                    data-testid="trigger-popover-desc-footer"
                >
                    {t(active.description)}
                </div>
            )}
        </div>
    );
}
