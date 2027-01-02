import type { ReactNode } from "react";

import { useI18n } from "../../../context/HarnessContext.js";
import { formatCharTokenEstimate } from "../../../lib/format.js";
import styles from "../../../styles/Overlays.module.css";
import { ArrowLeftIcon } from "../../ui/Icons.js";
import { Btn, Field, Textarea } from "../../ui/Primitives.js";

export function SettingsTextEditor({
    title,
    banner,
    fieldLabel,
    fieldHint,
    value,
    placeholder,
    tall = false,
    beforeField,
    saveLabel,
    saveDisabled,
    allowClear = false,
    onChange,
    onSave,
    onCancel,
}: {
    readonly title: string;
    readonly banner: string;
    readonly fieldLabel: string;
    readonly fieldHint?: string;
    readonly value: string;
    readonly placeholder?: string;
    readonly tall?: boolean;
    readonly beforeField?: ReactNode;
    readonly saveLabel?: string;
    readonly saveDisabled?: boolean;
    readonly allowClear?: boolean;
    readonly onChange: (next: string) => void;
    readonly onSave: () => void;
    readonly onCancel: () => void;
}) {
    const { t } = useI18n();

    return (
        <div className={styles.editorView}>
            <div className={styles.editorHeader}>
                <Btn
                    size="xs"
                    variant="ghost"
                    icon={<ArrowLeftIcon size={13} />}
                    onClick={onCancel}
                >
                    {t("Back")}
                </Btn>
                <h3 className={styles.editorTitle}>{title}</h3>
                <div className={styles.row}>
                    <Btn size="xs" variant="ghost" onClick={onCancel}>
                        {t("Cancel")}
                    </Btn>
                    <Btn size="xs" variant="primary" disabled={saveDisabled} onClick={onSave}>
                        {saveLabel ?? t("Save")}
                    </Btn>
                </div>
            </div>

            <div className={styles.editorBanner}>{banner}</div>

            {beforeField}

            <Field label={fieldLabel} hint={fieldHint}>
                <Textarea
                    className={tall ? styles.longTextEditorTall : styles.longTextEditor}
                    value={value}
                    placeholder={placeholder}
                    onChange={(e) => onChange(e.target.value)}
                />
            </Field>

            <div className="h-between">
                <span className={`${styles.muted} h-mono`}>
                    {formatCharTokenEstimate(value, t)}
                </span>
                {allowClear && value.length > 0 && (
                    <Btn size="xs" variant="ghost" onClick={() => onChange("")}>
                        {t("Clear")}
                    </Btn>
                )}
            </div>
        </div>
    );
}
