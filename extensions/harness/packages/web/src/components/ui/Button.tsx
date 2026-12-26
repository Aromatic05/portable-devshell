import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "success" | "warning";
export type ButtonSize = "xs" | "sm" | "md" | "icon";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: ButtonVariant;
    size?: ButtonSize;
    children?: ReactNode;
}

export function Button({
    variant = "secondary",
    size = "sm",
    type = "button",
    className,
    children,
    ...rest
}: ButtonProps) {
    const classes = ["ui-btn", `ui-btn--${variant}`, `ui-btn--${size}`, className]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <button type={type} className={classes} {...rest}>
            {children}
        </button>
    );
}
