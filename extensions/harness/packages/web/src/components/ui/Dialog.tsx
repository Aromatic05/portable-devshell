import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../context/HarnessContext.js";
import { XIcon } from "./Icons.js";

export type DialogSize = "sm" | "md" | "lg" | "xl";

const OPEN_DIALOG_STACK: symbol[] = [];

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
    const idRef = useRef<symbol | null>(null);
    if (!idRef.current) idRef.current = Symbol("dialog");
    const dialogRef = useRef<HTMLDivElement | null>(null);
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
        const id = idRef.current!;
        OPEN_DIALOG_STACK.push(id);
        const onKey = (e: KeyboardEvent): void => {
            if (OPEN_DIALOG_STACK[OPEN_DIALOG_STACK.length - 1] !== id) return;
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                escapeRef.current();
                return;
            }
            if (e.key === "Tab" && dialogRef.current) {
                const focusable = Array.from(
                    dialogRef.current.querySelectorAll<HTMLElement>(
                        'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
                    ),
                ).filter((el) => el.offsetParent !== null);
                if (focusable.length === 0) return;
                const first = focusable[0]!;
                const last = focusable[focusable.length - 1]!;
                const active = document.activeElement;
                if (e.shiftKey) {
                    if (active === first || !dialogRef.current.contains(active)) {
                        e.preventDefault();
                        last.focus();
                    }
                } else if (active === last || !dialogRef.current.contains(active)) {
                    e.preventDefault();
                    first.focus();
                }
            }
        };
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("keydown", onKey);
            const idx = OPEN_DIALOG_STACK.lastIndexOf(id);
            if (idx !== -1) OPEN_DIALOG_STACK.splice(idx, 1);
        };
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
            <div
                ref={dialogRef}
                className={dialogClass}
                role="dialog"
                aria-modal="true"
                aria-label={title}
            >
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
