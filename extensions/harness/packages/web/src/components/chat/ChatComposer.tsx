import type { ExecutionMode, InteractMode } from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { SendIcon, StopIcon } from "../ui/Icons.js";

export interface ChatComposerProps {
    disabled: boolean;
    isRunning: boolean;
    canSteer: boolean;
    executionMode: ExecutionMode;
    driverLabel: string;
    model?: string;
    onSend: (message: string, mode: InteractMode) => void;
    onAbort: () => void;
}

export function ChatComposer({
    disabled,
    isRunning,
    canSteer,
    executionMode,
    driverLabel,
    model,
    onSend,
    onAbort,
}: ChatComposerProps) {
    const [draft, setDraft] = useState("");
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    useEffect(() => {
        const el = textareaRef.current;
        if (el === null) {
            return;
        }
        el.style.height = "auto";
        el.style.height = `${Math.min(190, Math.max(46, el.scrollHeight))}px`;
    }, [draft]);

    const submitWithMode = useStableCallback((mode: InteractMode): void => {
        const trimmed = draft.trim();
        if (trimmed.length === 0 || disabled) {
            return;
        }
        setDraft("");
        onSend(trimmed, mode);
    });

    const handleKeyDown = useStableCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) {
            return;
        }
        if (event.shiftKey) {
            return;
        }
        event.preventDefault();
        if (event.altKey) {
            submitWithMode("followUp");
            return;
        }
        const defaultMode: InteractMode = isRunning && canSteer ? "steer" : "followUp";
        submitWithMode(defaultMode);
    });

    const handleSendClick = useStableCallback((): void => {
        const defaultMode: InteractMode = isRunning && canSteer ? "steer" : "followUp";
        submitWithMode(defaultMode);
    });

    const handleAbortClick = useStableCallback((): void => {
        onAbort();
    });

    const canSubmit = draft.trim().length > 0 && !disabled;

    return (
        <div className="composer-box">
            <textarea
                ref={textareaRef}
                className="composer-textarea"
                aria-label="Message prompt"
                placeholder={
                    isRunning
                        ? canSteer
                            ? "Steer active run (Enter) or queue follow-up (Alt+Enter)..."
                            : "Queue follow-up message (Enter / Alt+Enter)..."
                        : "Ask DevShell Harness to code, review, or coordinate agents..."
                }
                value={draft}
                disabled={disabled}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleKeyDown}
                rows={1}
            />
            <div className="composer-footer">
                <div className="composer-hints">
                    <Badge
                        variant={executionMode === "devshell-strict" ? "amber" : "neutral"}
                        size="xs"
                        mono
                    >
                        {executionMode}
                    </Badge>
                    <Badge variant="blue" size="xs">
                        {model !== undefined && model.length > 0
                            ? `${driverLabel} · ${model}`
                            : driverLabel}
                    </Badge>
                    <span>
                        <kbd className="kbd">Enter</kbd> {isRunning && canSteer ? "Steer" : "Send"}
                    </span>
                    <span>
                        <kbd className="kbd">Alt+Enter</kbd> Queue
                    </span>
                    <span>
                        <kbd className="kbd">Shift+Enter</kbd> Newline
                    </span>
                </div>

                <div className="composer-controls">
                    {isRunning ? (
                        <Button variant="danger" size="sm" onClick={handleAbortClick}>
                            <StopIcon size={12} />
                            <span>Stop</span>
                        </Button>
                    ) : null}
                    <Button
                        variant="primary"
                        size="sm"
                        disabled={!canSubmit}
                        onClick={handleSendClick}
                    >
                        <SendIcon size={12} />
                        <span>{isRunning && canSteer ? "Steer" : "Send"}</span>
                    </Button>
                </div>
            </div>
        </div>
    );
}
