import { memo, useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import styles from "../../styles/Chat.module.css";

export interface TurnMinimapEntry {
    readonly id: string;
    readonly userPrompt: string;
    readonly assistantPreview: string;
    readonly collapsed?: boolean;
}

export interface TurnMinimapProps {
    readonly entries: readonly TurnMinimapEntry[];
    readonly activeId?: string;
    readonly hasOlder?: boolean;
    readonly loadingOlder?: boolean;
    readonly onLoadOlder?: () => void;
    readonly onJumpToSegment: (segmentId: string) => void;
}

export const TurnMinimap = memo(function TurnMinimap({
    entries,
    activeId,
    hasOlder = false,
    loadingOlder = false,
    onLoadOlder,
    onJumpToSegment,
}: TurnMinimapProps) {
    const { locale, t } = useI18n();
    const [hovered, setHovered] = useState<string | "older" | undefined>(undefined);

    if (entries.length < 2 && !hasOlder) return null;

    const showingOlder = hovered === "older" && hasOlder;
    const hoveredEntry =
        hovered && hovered !== "older" ? entries.find((e) => e.id === hovered) : undefined;

    return (
        <nav
            className={styles.minimap}
            aria-label={t("Turn navigation")}
            data-testid="turn-minimap"
            onMouseLeave={() => setHovered(undefined)}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setHovered(undefined);
                }
            }}
        >
            <div className={styles.minimapRail}>
                {hasOlder && (
                    <button
                        type="button"
                        className={styles.minimapOlder}
                        data-testid="turn-minimap-older"
                        aria-label={loadingOlder ? t("Loading...") : t("Load earlier messages")}
                        disabled={loadingOlder || !onLoadOlder}
                        onMouseEnter={() => setHovered("older")}
                        onFocus={() => setHovered("older")}
                        onClick={() => onLoadOlder?.()}
                    >
                        <span className={styles.minimapOlderDots} aria-hidden="true" />
                    </button>
                )}
                {entries.map((entry, idx) => {
                    const active = entry.id === activeId;
                    const label = entry.userPrompt || t("Jump to turn {n}", { n: idx + 1 });
                    return (
                        <button
                            key={entry.id}
                            type="button"
                            className={`${styles.minimapTick}${active ? ` ${styles.minimapTickActive}` : ""}${entry.collapsed ? ` ${styles.minimapTickCollapsed}` : ""}`}
                            aria-label={label}
                            aria-current={active ? "true" : undefined}
                            data-turn-key={entry.id}
                            onMouseEnter={() => setHovered(entry.id)}
                            onFocus={() => setHovered(entry.id)}
                            onClick={() => onJumpToSegment(entry.id)}
                        >
                            <span className={styles.minimapBar} aria-hidden="true" />
                        </button>
                    );
                })}
            </div>
            {showingOlder ? (
                <div className={styles.minimapCard} role="tooltip" data-testid="turn-minimap-card">
                    <div className={styles.minimapCardPrompt}>
                        {loadingOlder
                            ? t("Loading...")
                            : locale === "zh"
                              ? "更早的对话未加载"
                              : "Earlier turns not loaded"}
                    </div>
                    <div className={styles.minimapCardPreview}>
                        {locale === "zh" ? "点击加载更早消息" : "Click to load earlier messages"}
                    </div>
                </div>
            ) : (
                hoveredEntry && (
                    <div
                        className={styles.minimapCard}
                        role="tooltip"
                        data-testid="turn-minimap-card"
                    >
                        <div className={styles.minimapCardPrompt} dir="auto">
                            {hoveredEntry.userPrompt ||
                                (locale === "zh" ? "较早消息" : "Earlier messages")}
                        </div>
                        {hoveredEntry.assistantPreview && (
                            <div className={styles.minimapCardPreview} dir="auto">
                                {hoveredEntry.assistantPreview}
                            </div>
                        )}
                    </div>
                )
            )}
        </nav>
    );
});
