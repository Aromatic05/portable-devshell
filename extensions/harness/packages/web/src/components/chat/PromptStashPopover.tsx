import type { RefObject } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import { compactPreview, formatTimestamp } from "../../lib/format.js";
import type { PromptStashEntry } from "../../lib/promptStash.js";
import styles from "../../styles/Chat.module.css";
import { ArchiveIcon, ArrowUpRightIcon, PlusIcon, TrashIcon } from "../ui/Icons.js";
import { Popover } from "../ui/Popover.js";
import { Btn, IconBtn } from "../ui/Primitives.js";

export interface PromptStashPopoverProps {
    readonly open: boolean;
    readonly anchorRef: RefObject<HTMLElement | null>;
    readonly extraRefs?: readonly RefObject<HTMLElement | null>[];
    readonly entries: readonly PromptStashEntry[];
    readonly canStashCurrent: boolean;
    readonly onStashCurrent: () => void;
    readonly onPop: (entry: PromptStashEntry) => void;
    readonly onInsert: (entry: PromptStashEntry) => void;
    readonly onDelete: (id: string) => void;
    readonly onClose: () => void;
}

export function PromptStashPopover({
    open,
    anchorRef,
    extraRefs,
    entries,
    canStashCurrent,
    onStashCurrent,
    onPop,
    onInsert,
    onDelete,
    onClose,
}: PromptStashPopoverProps) {
    const { t } = useI18n();

    return (
        <Popover
            open={open}
            anchorRef={anchorRef}
            extraRefs={extraRefs}
            onClose={onClose}
            placement="top"
            align="right"
            width={340}
            maxHeightCap={340}
            ariaLabel={t("Prompt stash")}
            testId="prompt-stash-popover"
            className={styles.stashPopover}
        >
            <div className={styles.stashPopoverHeader}>
                <span className={styles.stashPopoverTitle}>
                    <ArchiveIcon size={12} />
                    <span>{t("Prompt Stash")}</span>
                    {entries.length > 0 && (
                        <span className={styles.stashCountTag}>{entries.length}</span>
                    )}
                </span>
                {canStashCurrent && (
                    <Btn size="xs" variant="secondary" onClick={onStashCurrent}>
                        {t("Stash current")}
                    </Btn>
                )}
            </div>
            <div className={styles.stashPopoverList}>
                {entries.length === 0 ? (
                    <div className={styles.stashPopoverEmpty}>
                        {t("No stashed prompts yet. Press Ctrl+Shift+S to stash your draft.")}
                    </div>
                ) : (
                    entries.map((entry) => (
                        <div key={entry.id} className={styles.stashItem} data-testid="stash-item">
                            <button
                                type="button"
                                className={styles.stashItemMain}
                                title={t("Pop (restore & remove)")}
                                onClick={() => onPop(entry)}
                            >
                                <span className={styles.stashItemPreview}>
                                    {compactPreview(entry.text, 140)}
                                </span>
                                <span className={styles.stashItemTime}>
                                    {formatTimestamp(entry.createdAt)}
                                </span>
                            </button>
                            <div className={styles.stashItemActions}>
                                <IconBtn
                                    label={t("Pop (restore & remove)")}
                                    onClick={() => onPop(entry)}
                                >
                                    <ArrowUpRightIcon size={12} />
                                </IconBtn>
                                <IconBtn label={t("Insert")} onClick={() => onInsert(entry)}>
                                    <PlusIcon size={12} />
                                </IconBtn>
                                <IconBtn label={t("Delete")} onClick={() => onDelete(entry.id)}>
                                    <TrashIcon size={12} />
                                </IconBtn>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </Popover>
    );
}
