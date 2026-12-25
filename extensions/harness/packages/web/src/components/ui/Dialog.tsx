import { useEffect, type ReactNode } from "react";
import { Button } from "./Button.js";
import { XIcon } from "./Icons.js";

export interface DialogProps {
    open: boolean;
    title: string;
    onClose: () => void;
    footer?: ReactNode;
    size?: "md" | "lg" | "xl";
    bare?: boolean;
    className?: string;
    children: ReactNode;
}

export function Dialog({
    open,
    title,
    onClose,
    footer,
    size = "md",
    bare = false,
    className,
    children,
}: DialogProps) {
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [open, onClose]);

    if (!open) {
        return null;
    }

    const dialogClasses = ["ui-dialog", `ui-dialog--${size}`, className]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <div
            className="ui-dialog-backdrop"
            role="presentation"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <div className={dialogClasses} role="dialog" aria-modal="true" aria-label={title}>
                {bare ? (
                    children
                ) : (
                    <>
                        <div className="ui-dialog-header">
                            <h2 className="ui-dialog-title">{title}</h2>
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Close dialog"
                                title="Close (Esc)"
                                onClick={onClose}
                            >
                                <XIcon size={15} />
                            </Button>
                        </div>
                        <div className="ui-dialog-body">{children}</div>
                        {footer !== undefined ? (
                            <div className="ui-dialog-footer">{footer}</div>
                        ) : null}
                    </>
                )}
            </div>
        </div>
    );
}
