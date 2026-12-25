import type { InputHTMLAttributes, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";

export type InputSize = "sm" | "md";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
    size?: InputSize;
}

export function Input({ size = "sm", className, ...rest }: InputProps) {
    const classes = ["ui-input", `ui-input--${size}`, className]
        .filter((part): part is string => Boolean(part))
        .join(" ");
    return <input className={classes} {...rest} />;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
    size?: InputSize;
}

export function Select({ size = "sm", className, ...rest }: SelectProps) {
    const classes = ["ui-select", `ui-select--${size}`, className]
        .filter((part): part is string => Boolean(part))
        .join(" ");
    return <select className={classes} {...rest} />;
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {}

export function Textarea({ className, ...rest }: TextareaProps) {
    const classes = ["ui-textarea", className]
        .filter((part): part is string => Boolean(part))
        .join(" ");
    return <textarea className={classes} {...rest} />;
}
