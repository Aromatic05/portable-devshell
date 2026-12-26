import { useId, type ReactNode } from "react";

export interface SwitchProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled?: boolean;
    id?: string;
    label?: ReactNode;
    description?: string;
    ariaLabel?: string;
}

export function Switch({
    checked,
    onChange,
    disabled = false,
    id,
    label,
    description,
    ariaLabel,
}: SwitchProps) {
    const generatedLabelId = useId();
    const generatedDescId = useId();
    const hasExplicitAriaLabel = ariaLabel !== undefined && ariaLabel.trim().length > 0;
    const labelId = label !== undefined && !hasExplicitAriaLabel ? generatedLabelId : undefined;
    const descId = description !== undefined ? generatedDescId : undefined;

    const button = (
        <button
            id={id}
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={hasExplicitAriaLabel ? ariaLabel : undefined}
            aria-labelledby={labelId}
            aria-describedby={descId}
            disabled={disabled}
            className={`ui-switch${checked ? " ui-switch--checked" : ""}`}
            onClick={() => {
                if (!disabled) {
                    onChange(!checked);
                }
            }}
        >
            <span className="ui-switch-thumb" aria-hidden="true" />
        </button>
    );

    if (label === undefined && description === undefined) {
        return button;
    }

    return (
        <div
            className={`ui-switch-row${disabled ? " ui-switch-row--disabled" : ""}`}
            onClick={() => {
                if (!disabled) {
                    onChange(!checked);
                }
            }}
        >
            <div className="ui-switch-copy">
                {label !== undefined ? (
                    <span id={labelId} className="ui-switch-label">
                        {label}
                    </span>
                ) : null}
                {description !== undefined ? (
                    <span id={descId} className="ui-switch-desc">
                        {description}
                    </span>
                ) : null}
            </div>
            <div
                onClick={(event) => {
                    event.stopPropagation();
                }}
            >
                {button}
            </div>
        </div>
    );
}
