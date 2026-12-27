import type { MutableRefObject } from "react";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { inferRepo, type Entry, type GroupName, type PaletteView } from "./PaletteHelpers.js";

export function PalettePreviewCard({ view, query }: { view: PaletteView; query: string }) {
    const { t } = useI18n();
    const isNew = view.kind === "add-project-new-git";
    const isClone = view.kind === "add-project-clone";
    const repo = isClone ? inferRepo(query) : "";
    const title = isNew
        ? query.trim() || t("New Git project")
        : isClone
          ? repo || t("Clone Git repository")
          : view.kind === "rename-thread"
            ? query.trim() || view.thread.title
            : "";
    const sub = isNew
        ? query.trim()
            ? t("Creates ~/projects/{name} on {instance}", {
                  name: query.trim(),
                  instance: view.instance,
              })
            : t("Initializes inside ~/projects/ on {instance}", { instance: view.instance })
        : isClone
          ? repo
              ? t("Clones into ~/projects/{repo} on {instance}", { repo, instance: view.instance })
              : t("Clones into ~/projects/ on {instance}", { instance: view.instance })
          : view.kind === "rename-thread"
            ? view.thread.path
            : "";
    return (
        <div
            className="palette-preview-card"
            data-testid={
                isNew ? "palette-new-git-preview" : isClone ? "palette-clone-preview" : undefined
            }
        >
            <span className="palette-preview-icon">
                {isNew ? (
                    <Ic.FolderIcon size={15} />
                ) : isClone ? (
                    <Ic.GlobeIcon size={15} />
                ) : (
                    <Ic.PencilIcon size={15} />
                )}
            </span>
            <div className="palette-preview-copy">
                <span className="palette-preview-title">{title}</span>
                <span className="palette-preview-sub mono" dir="ltr">
                    {sub}
                </span>
            </div>
        </div>
    );
}

export function PaletteEntryGroup({
    group,
    entries,
    clamped,
    showChevron,
    itemRefs,
    onHover,
}: {
    group: GroupName;
    entries: readonly Entry[];
    clamped: number;
    showChevron: boolean;
    itemRefs: MutableRefObject<Map<number, HTMLButtonElement | null>>;
    onHover: (idx: number) => void;
}) {
    const { t } = useI18n();
    const items = entries
        .map((entry, idx) => ({ entry, idx }))
        .filter((x) => x.entry.group === group);
    if (!items.length) return null;
    return (
        <div className="palette-group">
            <div className="palette-group-label">{t(group)}</div>
            {items.map(({ entry, idx }) => (
                <button
                    key={entry.id}
                    ref={(el) => {
                        itemRefs.current.set(idx, el);
                    }}
                    type="button"
                    role="option"
                    aria-selected={idx === clamped}
                    className={`palette-item${idx === clamped ? " palette-item--active" : ""}`}
                    onMouseEnter={() => onHover(idx)}
                    onClick={() => entry.run()}
                >
                    <span className="palette-item-icon">{entry.icon}</span>
                    <span className="palette-item-text">
                        <span
                            className={`palette-item-label${entry.monoLabel ? " mono" : ""}`}
                            dir={entry.monoLabel ? "ltr" : undefined}
                        >
                            {entry.label}
                        </span>
                        {entry.sub && (
                            <span
                                className={`palette-item-sub${entry.monoSub ? " mono" : ""}`}
                                dir={entry.monoSub ? "ltr" : undefined}
                            >
                                {entry.sub}
                            </span>
                        )}
                    </span>
                    <span className="palette-item-meta">
                        {entry.badge && <span className="palette-item-badge">{entry.badge}</span>}
                        {entry.hint && <span className="palette-item-hint">{entry.hint}</span>}
                        {showChevron && <Ic.ChevronRightIcon size={13} />}
                    </span>
                </button>
            ))}
        </div>
    );
}
