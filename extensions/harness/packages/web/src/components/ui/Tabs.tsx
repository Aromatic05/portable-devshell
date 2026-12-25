import type { ReactNode } from "react";

export interface TabOption<T extends string> {
    id: T;
    label: string;
    icon?: ReactNode;
    count?: number;
}

export interface TabsProps<T extends string> {
    tabs: readonly TabOption<T>[];
    value: T;
    onChange: (value: T) => void;
    ariaLabel?: string;
}

export function Tabs<T extends string>({
    tabs,
    value,
    onChange,
    ariaLabel = "Inspector tabs",
}: TabsProps<T>) {
    return (
        <div className="ui-tabs" role="tablist" aria-label={ariaLabel}>
            {tabs.map((tab) => {
                const active = tab.id === value;
                return (
                    <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`ui-tab${active ? " ui-tab--active" : ""}`}
                        onClick={() => onChange(tab.id)}
                    >
                        {tab.icon}
                        <span>{tab.label}</span>
                        {tab.count !== undefined && tab.count > 0 ? (
                            <span className="ui-tab-count">{tab.count}</span>
                        ) : null}
                    </button>
                );
            })}
        </div>
    );
}
