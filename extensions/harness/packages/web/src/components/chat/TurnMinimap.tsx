import { memo, useState } from "react";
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
    onSelectTurn: (turnKey: string, anchorItemId: string) => void;
}

export const TurnMinimap = memo(function TurnMinimap({
    entries,
    activeTurnKey,
    onSelectTurn,
}: TurnMinimapProps) {
    const { t } = useI18n();
    const [hoveredKey, setHoveredKey] = useState<string | undefined>();

    if (entries.length < 2) return null;

    const hoveredEntry = hoveredKey ? entries.find((e) => e.turnKey === hoveredKey) : undefined;

    return (
        <nav
            className="turn-minimap"
            aria-label={t("Turn navigation")}
            data-testid="turn-minimap"
            onMouseLeave={() => setHoveredKey(undefined)}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setHoveredKey(undefined);
                }
            }}
        >
            <div className="turn-minimap-rail">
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
                            onMouseEnter={() => setHoveredKey(entry.turnKey)}
                            onFocus={() => setHoveredKey(entry.turnKey)}
                            onClick={() => onSelectTurn(entry.turnKey, entry.anchorItemId)}
                        >
                            <span className="turn-minimap-bar" aria-hidden="true" />
                        </button>
                    );
                })}
            </div>
            {hoveredEntry && (
                <div className="turn-minimap-card" role="tooltip" data-testid="turn-minimap-card">
                    <div className="turn-minimap-card-prompt" dir="auto">
                        {hoveredEntry.userPrompt || t("Earlier messages")}
                    </div>
                    {hoveredEntry.assistantPreview && (
                        <div className="turn-minimap-card-preview" dir="auto">
                            {hoveredEntry.assistantPreview}
                        </div>
                    )}
                </div>
            )}
        </nav>
    );
});
