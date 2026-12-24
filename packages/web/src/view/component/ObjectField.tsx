import type { JsonValue } from "@portable-devshell/shared";

export interface FieldSpec {
    label: string;
    type?: "boolean" | "number" | "string";
    options?: readonly string[];
    initial?: string | boolean;
    maxLength?: number;
    placeholder?: string;
    min?: number;
    wide?: boolean;
    required?: boolean;
    readOnly?: boolean;
}

export function ObjectField({
    spec,
    value,
    disabled,
    change,
}: {
    spec: FieldSpec;
    value?: JsonValue;
    disabled: boolean;
    change(value: JsonValue | undefined): void;
}) {
    const { label, type, options, initial, wide } = spec;
    const locked = disabled || spec.readOnly;
    if (type === "boolean")
        return (
            <label className="check-field">
                <input
                    type="checkbox"
                    disabled={locked}
                    checked={(value ?? initial) === true}
                    onChange={(event) => change(event.target.checked)}
                />
                <span>{label}</span>
            </label>
        );
    const text =
        typeof value === "string" || typeof value === "number" ? value : String(initial ?? "");
    return (
        <label className={wide ? "form-field wide" : "form-field"}>
            <span>{label}</span>
            {options ? (
                <select
                    value={text}
                    disabled={locked}
                    onChange={(event) =>
                        change(event.target.value === "" ? undefined : event.target.value)
                    }
                >
                    {!spec.required || text === "" ? <option value="">— Select —</option> : null}
                    {options.map((option) => (
                        <option key={option} value={option}>
                            {option}
                        </option>
                    ))}
                </select>
            ) : (
                <input
                    disabled={locked}
                    type={type === "number" ? "number" : "text"}
                    value={text}
                    min={spec.min}
                    maxLength={spec.maxLength}
                    placeholder={spec.placeholder}
                    onChange={({ target }) => {
                        if (type === "number") {
                            if (target.value.trim() === "") change(undefined);
                            else {
                                const parsed = Number(target.value);
                                if (Number.isFinite(parsed)) change(parsed);
                            }
                            return;
                        }
                        if (!target.value.trim() && !spec.required) change(undefined);
                        else change(target.value);
                    }}
                />
            )}
        </label>
    );
}
