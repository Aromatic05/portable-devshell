import { useMemo, useState, type ReactNode } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import overlays from "../../styles/Overlays.module.css";
import shell from "../../styles/Shell.module.css";
import { ArrowLeftIcon, XIcon } from "../ui/Icons.js";
import { Btn, IconBtn, SearchBox } from "../ui/Primitives.js";

export interface SettingsTabDef<T extends string = string> {
    readonly id: T;
    readonly label: string;
    readonly badge?: string | number;
}

export interface SettingsSearchEntry<T extends string = string> {
    readonly tab: T;
    readonly title: string;
    readonly keywords: string;
}

export function BotsSettingsChrome<T extends string>({
    title,
    headerActions,
    tabs,
    activeTab,
    onSelectTab,
    searchIndex,
    searchPlaceholder,
    footer,
    onBack,
    backLabel,
    onClose,
    children,
}: {
    readonly title: string;
    readonly headerActions?: ReactNode;
    readonly tabs: readonly SettingsTabDef<T>[];
    readonly activeTab: T;
    readonly onSelectTab: (tab: T) => void;
    readonly searchIndex: readonly SettingsSearchEntry<T>[];
    readonly searchPlaceholder?: string;
    readonly footer?: ReactNode;
    readonly onBack?: () => void;
    readonly backLabel?: string;
    readonly onClose: () => void;
    readonly children: ReactNode;
}) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");

    const tabLabelById = useMemo(
        () => new Map<T, string>(tabs.map((tab) => [tab.id, tab.label])),
        [tabs],
    );

    const hits = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        return searchIndex.filter((entry) => {
            if (!tabLabelById.has(entry.tab)) return false;
            const tabLabel = tabLabelById.get(entry.tab) ?? "";
            const haystack =
                `${entry.title} ${t(entry.title)} ${entry.keywords} ${tabLabel}`.toLowerCase();
            return haystack.includes(q);
        });
    }, [query, searchIndex, tabLabelById, t]);

    return (
        <div className={overlays.settingsLayout}>
            <nav className={overlays.settingsRail} aria-label={t("Settings sections")}>
                <div className={overlays.settingsSearchWrap}>
                    <SearchBox
                        value={query}
                        onChange={setQuery}
                        placeholder={searchPlaceholder ?? t("Search settings...")}
                    />
                </div>
                {query.trim() ? (
                    <div className={shell.botsSearchHits} role="listbox">
                        {hits.length === 0 ? (
                            <span className={shell.botsFlatMeta} style={{ padding: "6px 8px" }}>
                                {t("No matching settings")}
                            </span>
                        ) : (
                            hits.map((h) => (
                                <button
                                    key={`${h.tab}:${h.title}`}
                                    type="button"
                                    className={shell.botsSearchHitBtn}
                                    onClick={() => {
                                        onSelectTab(h.tab);
                                        setQuery("");
                                    }}
                                >
                                    <span>{t(h.title)}</span>
                                    <span className={overlays.settingsSearchResultSub}>
                                        {tabLabelById.get(h.tab)}
                                    </span>
                                </button>
                            ))
                        )}
                    </div>
                ) : (
                    <div
                        role="tablist"
                        style={{ display: "flex", flexDirection: "column", gap: 2 }}
                    >
                        {tabs.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                aria-selected={activeTab === tab.id}
                                data-testid={`bots-subtab-${tab.id}`}
                                className={`${overlays.settingsRailItem}${activeTab === tab.id ? ` ${overlays.settingsRailItemActive}` : ""}`}
                                style={{ justifyContent: "space-between" }}
                                onClick={() => onSelectTab(tab.id)}
                            >
                                <span>{tab.label}</span>
                                {tab.badge !== undefined && tab.badge !== 0 && (
                                    <span className={overlays.settingsSearchResultSub}>
                                        {tab.badge}
                                    </span>
                                )}
                            </button>
                        ))}
                    </div>
                )}
            </nav>

            <div className={overlays.settingsMain}>
                <div className={overlays.settingsScopeBar}>
                    <div className={shell.botsInlineRow}>
                        {onBack && (
                            <Btn
                                variant="ghost"
                                size="xs"
                                icon={<ArrowLeftIcon size={13} />}
                                onClick={onBack}
                            >
                                {backLabel ?? t("Back")}
                            </Btn>
                        )}
                        <strong className={shell.botsDetailTitle}>{title}</strong>
                    </div>
                    <div className={shell.botsInlineRow}>
                        {headerActions}
                        <IconBtn
                            label={t("Close")}
                            title={t("Close (Esc)")}
                            onClick={onClose}
                            icon={<XIcon size={14} />}
                        />
                    </div>
                </div>
                <div className={overlays.settingsContent}>{children}</div>
                {footer && (
                    <div
                        className={overlays.settingsScopeBar}
                        style={{
                            borderBottom: "none",
                            borderTop: "1px solid var(--border-hairline)",
                        }}
                    >
                        {footer}
                    </div>
                )}
            </div>
        </div>
    );
}
