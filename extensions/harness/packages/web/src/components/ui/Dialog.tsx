import { useEffect, type ReactNode } from "react";
import { Button } from "./Button.js";
import { XIcon } from "./Icons.js";

export interface DialogProps {
    open: boolean;
    title: string;
    onClose: () => void;
    footer?: ReactNode;
    children: ReactNode;
}

export function Dialog({ open, title, onClose, footer, children }: DialogProps) {
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                onClose();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [open, onClose]);

    if (!open) {
        return null;
    }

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
            <div className="ui-dialog" role="dialog" aria-modal="true" aria-label={title}>
                <div className="ui-dialog-header">
                    <h2 className="ui-dialog-title">{title}</h2>
                    <Button variant="ghost" size="icon" aria-label="Close dialog" onClick={onClose}>
                        <XIcon size={14} />
                    </Button>
                </div>
                <div className="ui-dialog-body">{children}</div>
                {footer !== undefined ? <div className="ui-dialog-footer">{footer}</div> : null}
            </div>
        </div>
    );
}
