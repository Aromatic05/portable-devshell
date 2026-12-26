import { useEffect, useRef, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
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
    const { t } = useI18n();
    const previousFocusRef = useRef<HTMLElement | null>(null);
    const backdropMouseDownRef = useRef(false);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const active = document.activeElement;
        previousFocusRef.current =
            active instanceof HTMLElement && active !== document.body ? active : null;

        return () => {
            const toRestore = previousFocusRef.current;
            previousFocusRef.current = null;
            if (toRestore !== null) {
                queueMicrotask(() => {
                    if (toRestore.isConnected) {
                        toRestore.focus({ preventScroll: true });
                    }
                });
            }
        };
    }, [open]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.stopPropagation();
                onCloseRef.current();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [open]);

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
                backdropMouseDownRef.current = event.target === event.currentTarget;
            }}
            onClick={(event) => {
                const startedOnBackdrop = backdropMouseDownRef.current;
                backdropMouseDownRef.current = false;
                if (startedOnBackdrop && event.target === event.currentTarget) {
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
                                aria-label={t("Close dialog")}
                                title={t("Close (Esc)")}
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
