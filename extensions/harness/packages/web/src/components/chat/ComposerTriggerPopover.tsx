import { FileIcon, SparklesIcon, TerminalIcon } from "../ui/Icons.js";

export type TriggerKind = "/" | "$" | "@";

export interface TriggerSuggestion {
    id: string;
    kind: TriggerKind;
    name: string;
    description: string;
    insertText: string;
    action?: "compact" | "spawn" | "diff" | "memory" | "rollback" | "settings";
}

export interface ComposerTriggerPopoverProps {
    open: boolean;
    kind: TriggerKind;
    query: string;
    items: readonly TriggerSuggestion[];
    activeIndex: number;
    loading?: boolean;
    onHoverIndex: (index: number) => void;
    onSelect: (item: TriggerSuggestion) => void;
}

export function ComposerTriggerPopover({
    open,
    kind,
    query,
    items,
    activeIndex,
    loading = false,
    onHoverIndex,
    onSelect,
}: ComposerTriggerPopoverProps) {
    if (!open) {
        return null;
    }

    const headerLabel =
        kind === "/" ? "Commands" : kind === "$" ? "DevShell Skills" : "Workspace Files";

    return (
        <div
            className="trigger-popover"
            role="listbox"
            aria-label={headerLabel}
            data-testid="composer-trigger-popover"
        >
            <div className="trigger-popover-header">
                <span>{headerLabel}</span>
                {query.length > 0 ? <span className="mono">{`${kind}${query}`}</span> : null}
            </div>
            <div className="trigger-popover-list">
                {loading && items.length === 0 ? (
                    <div className="trigger-popover-empty">Searching files...</div>
                ) : items.length === 0 ? (
                    <div className="trigger-popover-empty">
                        No matching {headerLabel.toLowerCase()}.
                    </div>
                ) : (
                    items.map((item, idx) => {
                        const active = idx === activeIndex;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="option"
                                aria-selected={active}
                                className={`trigger-item${active ? " trigger-item--active" : ""}`}
                                onMouseEnter={() => onHoverIndex(idx)}
                                onMouseDown={(event) => {
                                    event.preventDefault();
                                    onSelect(item);
                                }}
                            >
                                <span className="trigger-item-icon">
                                    {item.kind === "@" ? (
                                        <FileIcon size={13} />
                                    ) : item.kind === "$" ? (
                                        <SparklesIcon size={13} />
                                    ) : (
                                        <TerminalIcon size={13} />
                                    )}
                                </span>
                                <span className="trigger-item-name mono" dir="ltr">
                                    {item.name}
                                </span>
                                <span className="trigger-item-desc">{item.description}</span>
                            </button>
                        );
                    })
                )}
            </div>
        </div>
    );
}
