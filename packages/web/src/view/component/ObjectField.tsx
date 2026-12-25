import { useEffect, useRef, useState } from "react";
import type { JsonValue } from "@portable-devshell/shared";

export interface FieldSpec {
    label: string;
    type?: "boolean" | "number" | "string" | "string[]";
    options?: readonly string[];
    initial?: string | boolean;
    maxLength?: number;
    placeholder?: string;
    min?: number;
    wide?: boolean;
    required?: boolean;
    readOnly?: boolean;
}

function StringArrayField({
    spec,
    value,
    locked,
    change,
}: {
    spec: FieldSpec;
    value?: JsonValue;
    locked?: boolean;
    change(value: JsonValue | undefined): void;
}) {
    const serialized = Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string").join(", ")
        : "";
    const [text, setText] = useState(serialized);
    const focusedRef = useRef(false);
    const lastEmittedRef = useRef(serialized);

    useEffect(() => {
        if (serialized === lastEmittedRef.current) return;
        lastEmittedRef.current = serialized;
        if (!focusedRef.current) setText(serialized);
    }, [serialized]);

    return (
        <label className={spec.wide ? "form-field wide" : "form-field"}>
            <span>{spec.label}</span>
            <textarea
                disabled={locked}
                onBlur={() => {
                    focusedRef.current = false;
                    if (text !== serialized) setText(serialized);
                }}
                onChange={({ target }) => {
                    const next = target.value;
                    setText(next);
                    const items = next
                        .split(/[\n,]+/u)
                        .map((s) => s.trim())
                        .filter(Boolean);
                    lastEmittedRef.current = items.join(", ");
                    change(items.length === 0 && !spec.required ? undefined : items);
                }}
                onFocus={() => {
                    focusedRef.current = true;
                }}
                placeholder={spec.placeholder ?? "Comma or newline separated"}
                rows={2}
                value={text}
            />
        </label>
    );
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
    if (type === "string[]")
        return <StringArrayField change={change} locked={locked} spec={spec} value={value} />;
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
