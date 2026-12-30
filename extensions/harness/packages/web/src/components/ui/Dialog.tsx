import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../context/HarnessContext.js";
import { XIcon } from "./Icons.js";

export type DialogSize = "sm" | "md" | "lg" | "xl";

export interface DialogProps {
    readonly open: boolean;
    readonly title: string;
    readonly onClose: () => void;
    readonly onEscape?: () => void;
    readonly headerLeft?: ReactNode;
    readonly footer?: ReactNode;
    readonly size?: DialogSize;
    readonly bare?: boolean;
    readonly className?: string;
    readonly backdropClassName?: string;
    readonly testId?: string;
    readonly children: ReactNode;
}

export function Dialog(p: DialogProps) {
    const {
        open,
        title,
        onClose,
        onEscape,
        headerLeft,
        footer,
        size = "md",
        bare = false,
        className,
        backdropClassName,
        testId,
        children,
    } = p;
    const { t } = useI18n();
    const prevFocusRef = useRef<HTMLElement | null>(null);
    const backdropDownRef = useRef(false);
    const escapeRef = useRef(onEscape ?? onClose);
    escapeRef.current = onEscape ?? onClose;

    useEffect(() => {
        if (!open) return undefined;
        const active = document.activeElement;
        prevFocusRef.current =
            active instanceof HTMLElement && active !== document.body ? active : null;
        return () => {
            const target = prevFocusRef.current;
            prevFocusRef.current = null;
            if (target)
                queueMicrotask(() => {
                    if (target.isConnected) target.focus({ preventScroll: true });
                });
        };
    }, [open]);

    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e: KeyboardEvent): void => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            e.preventDefault();
            e.stopPropagation();
            escapeRef.current();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open]);

    if (!open) return null;
    const dialogClass = ["h-dialog", `h-dialog-${size}`, className].filter(Boolean).join(" ");
    const backdropClass = ["h-dialog-backdrop", backdropClassName].filter(Boolean).join(" ");

    const node = (
        <div
            className={backdropClass}
            role="presentation"
            data-testid={testId}
            onMouseDown={(e) => {
                backdropDownRef.current = e.target === e.currentTarget;
            }}
            onClick={(e) => {
                const ok = backdropDownRef.current;
                backdropDownRef.current = false;
                if (ok && e.target === e.currentTarget) onClose();
            }}
        >
            <div className={dialogClass} role="dialog" aria-modal="true" aria-label={title}>
                {bare ? (
                    children
                ) : (
                    <>
                        <div className="h-dialog-header">
                            {headerLeft ?? <h2 className="h-dialog-title">{title}</h2>}
                            <button
                                type="button"
                                className="h-btn h-btn-ghost h-icon-btn"
                                aria-label={t("Close dialog")}
                                title={t("Close (Esc)")}
                                onClick={onClose}
                            >
                                <XIcon size={15} />
                            </button>
                        </div>
                        <div className="h-dialog-body">{children}</div>
                        {footer !== undefined && <div className="h-dialog-footer">{footer}</div>}
                    </>
                )}
            </div>
        </div>
    );
    return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}
