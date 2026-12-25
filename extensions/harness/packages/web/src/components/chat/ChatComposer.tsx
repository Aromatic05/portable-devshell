import type {
    DriverStatusEntry,
    ExecutionMode,
    InteractMode,
} from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import { loadThreadDraft, saveThreadDraft } from "../../lib/drafts.js";
import { formatDriverLabel } from "../../lib/format.js";
import {
    ArrowUpIcon,
    FolderIcon,
    GitBranchIcon,
    LockIcon,
    PlusIcon,
    StopIcon,
} from "../ui/Icons.js";

export interface ChatComposerProps {
    draftKey: string;
    disabled: boolean;
    isRunning: boolean;
    canSteer: boolean;
    drivers: readonly DriverStatusEntry[];
    selectedDriverId: string;
    selectedModel?: string;
    executionMode: ExecutionMode;
    instanceName: string;
    worktreeBranch?: string;
    leftActionLabel: string;
    onLeftAction: () => void;
    onChangeDriver: (driverInstanceId: string) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    onSend: (message: string, mode: InteractMode) => void;
    onAbort: () => void;
}

export function ChatComposer({
    draftKey,
    disabled,
    isRunning,
    canSteer,
    drivers,
    selectedDriverId,
    selectedModel,
    executionMode,
    instanceName,
    worktreeBranch,
    leftActionLabel,
    onLeftAction,
    onChangeDriver,
    onChangeExecutionMode,
    onSend,
    onAbort,
}: ChatComposerProps) {
    const [draft, setDraft] = useState(() => loadThreadDraft(draftKey));
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const justEndedCompositionRef = useRef(false);
    const compositionTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    // Load per-thread draft and auto-focus textarea when switching threads
    useEffect(() => {
        setDraft(loadThreadDraft(draftKey));
        if (!disabled) {
            textareaRef.current?.focus();
        }
    }, [draftKey, disabled]);

    useEffect(() => {
        saveThreadDraft(draftKey, draft);
    }, [draftKey, draft]);

    useEffect(() => {
        return () => {
            if (compositionTimerRef.current !== undefined) {
                clearTimeout(compositionTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        const el = textareaRef.current;
        if (el === null) {
            return;
        }
        el.style.height = "auto";
        el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
    }, [draft]);

    const submitWithMode = useStableCallback((mode: InteractMode): void => {
        const trimmed = draft.trim();
        if (trimmed.length === 0 || disabled) {
            return;
        }
        setDraft("");
        saveThreadDraft(draftKey, "");
        onSend(trimmed, mode);
    });

    const handleKeyDown = useStableCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
        const isImeComposing =
            event.nativeEvent.isComposing ||
            event.keyCode === 229 ||
            justEndedCompositionRef.current;
        if (event.key !== "Enter" || isImeComposing) {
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

    const handleCompositionStart = useStableCallback((): void => {
        if (compositionTimerRef.current !== undefined) {
            clearTimeout(compositionTimerRef.current);
            compositionTimerRef.current = undefined;
        }
        justEndedCompositionRef.current = false;
    });

    const handleCompositionEnd = useStableCallback((): void => {
        justEndedCompositionRef.current = true;
        if (compositionTimerRef.current !== undefined) {
            clearTimeout(compositionTimerRef.current);
        }
        compositionTimerRef.current = setTimeout(() => {
            justEndedCompositionRef.current = false;
            compositionTimerRef.current = undefined;
        }, 80);
    });

    const canSubmit = draft.trim().length > 0 && !disabled;

    return (
        <div className="composer-wrapper">
            <div className="composer-card">
                <textarea
                    ref={textareaRef}
                    className="composer-textarea"
                    aria-label="Message prompt"
                    placeholder={
                        disabled
                            ? "This session has ended"
                            : "Ask anything... Enter to send, Alt+Enter to queue"
                    }
                    value={draft}
                    disabled={disabled}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleKeyDown}
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    rows={1}
                />

                <div className="composer-inner-bar">
                    <button
                        type="button"
                        className="composer-icon-btn"
                        aria-label={leftActionLabel}
                        title={leftActionLabel}
                        disabled={disabled}
                        onClick={onLeftAction}
                    >
                        <PlusIcon size={15} />
                    </button>

                    <div className="composer-inner-right">
                        <select
                            className="composer-pill-select"
                            aria-label="Select driver"
                            value={selectedDriverId}
                            disabled={disabled}
                            onChange={(event) => onChangeDriver(event.target.value)}
                        >
                            {drivers.length > 0 ? (
                                drivers.map((entry) => {
                                    const modelLabel =
                                        entry.config.id === selectedDriverId &&
                                        selectedModel !== undefined &&
                                        selectedModel.length > 0
                                            ? selectedModel
                                            : entry.config.model;
                                    return (
                                        <option key={entry.config.id} value={entry.config.id}>
                                            {modelLabel !== undefined && modelLabel.length > 0
                                                ? `${entry.config.name} · ${modelLabel}`
                                                : `${entry.config.name} (${formatDriverLabel(entry.config.driver)})`}
                                        </option>
                                    );
                                })
                            ) : (
                                <option value={selectedDriverId}>Default Driver</option>
                            )}
                        </select>

                        {isRunning && !canSubmit ? (
                            <button
                                type="button"
                                className="composer-circle-btn composer-circle-btn--stop"
                                aria-label="Stop active run"
                                title="Stop active run"
                                onClick={onAbort}
                            >
                                <StopIcon size={12} />
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="composer-circle-btn composer-circle-btn--send"
                                aria-label={isRunning && canSteer ? "Steer run" : "Send message"}
                                title={
                                    isRunning && canSteer
                                        ? "Steer active run (Enter)"
                                        : "Send message (Enter)"
                                }
                                disabled={!canSubmit}
                                onClick={handleSendClick}
                            >
                                <ArrowUpIcon size={15} />
                            </button>
                        )}
                    </div>
                </div>
            </div>

            <div className="composer-below-row">
                <div className="composer-env-meta" dir="ltr">
                    {worktreeBranch !== undefined ? (
                        <>
                            <GitBranchIcon size={12} />
                            <span>{instanceName}</span>
                            <span className="meta-dot">·</span>
                            <span>{worktreeBranch}</span>
                        </>
                    ) : (
                        <>
                            <FolderIcon size={12} />
                            <span>{instanceName}</span>
                            <span className="meta-dot">·</span>
                            <span>Local copy</span>
                        </>
                    )}
                </div>

                <label className="composer-mode-wrap" title="Execution sandbox mode">
                    <LockIcon size={12} />
                    <select
                        className="composer-mode-select"
                        aria-label="Execution mode"
                        value={executionMode}
                        onChange={(event) =>
                            onChangeExecutionMode(event.target.value as ExecutionMode)
                        }
                    >
                        <option value="local-hybrid">Hybrid</option>
                        <option value="devshell-strict">Strict</option>
                    </select>
                </label>
            </div>
        </div>
    );
}
