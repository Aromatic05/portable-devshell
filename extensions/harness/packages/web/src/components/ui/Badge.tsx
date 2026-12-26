import type { HTMLAttributes, ReactNode } from "react";

export type BadgeVariant = "neutral" | "blue" | "emerald" | "amber" | "rose" | "violet";
export type BadgeSize = "xs" | "sm";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
    variant?: BadgeVariant;
    size?: BadgeSize;
    mono?: boolean;
    children: ReactNode;
}

export function Badge({
    variant = "neutral",
    size = "xs",
    mono = false,
    className,
    children,
    ...rest
}: BadgeProps) {
    const classes = [
        "ui-badge",
        `ui-badge--${variant}`,
        `ui-badge--${size}`,
        mono ? "mono" : undefined,
        className,
    ]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <span className={classes} {...rest}>
            {children}
        </span>
    );
}
