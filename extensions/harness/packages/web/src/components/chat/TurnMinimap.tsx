import { memo, useEffect, useState } from "react";
import { useI18n } from "../../lib/i18n.js";

export interface TurnMinimapEntry {
    readonly turnKey: string;
    readonly anchorItemId: string;
    readonly userPrompt: string;
    readonly assistantPreview: string;
    readonly collapsed?: boolean;
}

export interface TurnMinimapProps {
    entries: readonly TurnMinimapEntry[];
    activeTurnKey?: string;
    hasOlderItems?: boolean;
    loadingOlder?: boolean;
    onLoadOlder?: () => void;
    onSelectTurn: (turnKey: string, anchorItemId: string) => void;
}

export const TurnMinimap = memo(function TurnMinimap({
    entries,
    activeTurnKey,
    hasOlderItems = false,
    loadingOlder = false,
    onLoadOlder,
    onSelectTurn,
}: TurnMinimapProps) {
    const { t } = useI18n();
    const [hoveredKey, setHoveredKey] = useState<string | undefined>();
    const [hoveredOlder, setHoveredOlder] = useState(false);

    useEffect(() => {
        if (!hasOlderItems) setHoveredOlder(false);
    }, [hasOlderItems]);

    if (entries.length < 2 && !hasOlderItems) return null;

    const hoveredEntry = hoveredKey ? entries.find((e) => e.turnKey === hoveredKey) : undefined;

    return (
        <nav
            className="turn-minimap"
            aria-label={t("Turn navigation")}
            data-testid="turn-minimap"
            onMouseLeave={() => {
                setHoveredKey(undefined);
                setHoveredOlder(false);
            }}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setHoveredKey(undefined);
                    setHoveredOlder(false);
                }
            }}
        >
            <div className="turn-minimap-rail">
                {hasOlderItems && (
                    <button
                        type="button"
                        className="turn-minimap-older"
                        data-testid="turn-minimap-older"
                        aria-label={loadingOlder ? t("Loading...") : t("Load earlier messages")}
                        disabled={loadingOlder || !onLoadOlder}
                        onMouseEnter={() => {
                            setHoveredKey(undefined);
                            setHoveredOlder(true);
                        }}
                        onFocus={() => {
                            setHoveredKey(undefined);
                            setHoveredOlder(true);
                        }}
                        onClick={() => onLoadOlder?.()}
                    >
                        <span className="turn-minimap-older-dots" aria-hidden="true" />
                    </button>
                )}
                {entries.map((entry, idx) => {
                    const active = entry.turnKey === activeTurnKey;
                    const label = entry.userPrompt || t("Jump to turn {n}", { n: idx + 1 });
                    return (
                        <button
                            key={entry.turnKey}
                            type="button"
                            className={`turn-minimap-tick${active ? " turn-minimap-tick--active" : ""}${entry.collapsed ? " turn-minimap-tick--collapsed" : ""}`}
                            aria-label={label}
                            aria-current={active ? "true" : undefined}
                            data-turn-key={entry.turnKey}
                            onMouseEnter={() => {
                                setHoveredOlder(false);
                                setHoveredKey(entry.turnKey);
                            }}
                            onFocus={() => {
                                setHoveredOlder(false);
                                setHoveredKey(entry.turnKey);
                            }}
                            onClick={() => onSelectTurn(entry.turnKey, entry.anchorItemId)}
                        >
                            <span className="turn-minimap-bar" aria-hidden="true" />
                        </button>
                    );
                })}
            </div>
            {hoveredOlder && hasOlderItems ? (
                <div className="turn-minimap-card" role="tooltip" data-testid="turn-minimap-card">
                    <div className="turn-minimap-card-prompt">
                        {loadingOlder ? t("Loading...") : t("Earlier turns not loaded")}
                    </div>
                    <div className="turn-minimap-card-preview">
                        {t("Click to load earlier messages")}
                    </div>
                </div>
            ) : (
                hoveredEntry && (
                    <div
                        className="turn-minimap-card"
                        role="tooltip"
                        data-testid="turn-minimap-card"
                    >
                        <div className="turn-minimap-card-prompt" dir="auto">
                            {hoveredEntry.userPrompt || t("Earlier messages")}
                        </div>
                        {hoveredEntry.assistantPreview && (
                            <div className="turn-minimap-card-preview" dir="auto">
                                {hoveredEntry.assistantPreview}
                            </div>
                        )}
                    </div>
                )
            )}
        </nav>
    );
});
