import { memo, useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import styles from "../../styles/Chat.module.css";

export interface TurnMinimapEntry {
    readonly id: string;
    readonly userPrompt: string;
    readonly assistantPreview: string;
}

export interface TurnMinimapProps {
    readonly entries: readonly TurnMinimapEntry[];
    readonly activeId?: string;
    readonly onJumpToSegment: (segmentId: string) => void;
}

export const TurnMinimap = memo(function TurnMinimap({
    entries,
    activeId,
    onJumpToSegment,
}: TurnMinimapProps) {
    const { locale, t } = useI18n();
    const [hovered, setHovered] = useState<string | undefined>(undefined);

    if (entries.length < 2) return null;

    const hoveredEntry = hovered ? entries.find((e) => e.id === hovered) : undefined;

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
                {entries.map((entry, idx) => {
                    const active = entry.id === activeId;
                    const label = entry.userPrompt || t("Jump to turn {n}", { n: idx + 1 });
                    return (
                        <button
                            key={entry.id}
                            type="button"
                            className={`${styles.minimapTick}${active ? ` ${styles.minimapTickActive}` : ""}`}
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
            {hoveredEntry && (
                <div className={styles.minimapCard} role="tooltip" data-testid="turn-minimap-card">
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
            )}
        </nav>
    );
});
