import type {
    ApprovalProfile,
    AttachmentRecord,
    DriverStatusEntry,
    ExecutionMode,
    FavoriteModelRef,
    InteractMode,
    ReasoningEffort,
    SlashCommandDescriptor,
} from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useMemo,
    useRef,
    useState,
    type ChangeEvent,
    type ClipboardEvent,
    type KeyboardEvent,
} from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import { loadThreadDraft, saveThreadDraft } from "../../lib/drafts.js";
import {
    formatApprovalProfileLabel,
    formatDriverLabel,
    formatReasoningEffortLabel,
} from "../../lib/format.js";
import {
    ArrowUpIcon,
    ChevronDownIcon,
    FolderIcon,
    GitBranchIcon,
    LockIcon,
    PaperclipIcon,
    PlusIcon,
    ProviderGlyph,
    ShieldIcon,
    StopIcon,
    XIcon,
} from "../ui/Icons.js";
import {
    ComposerTriggerPopover,
    type TriggerKind,
    type TriggerSuggestion,
} from "./ComposerTriggerPopover.js";
import { ModelPickerPopover } from "./ModelPickerPopover.js";

export interface ChatComposerProps {
    draftKey: string;
    disabled: boolean;
    isRunning: boolean;
    canSteer: boolean;
    drivers: readonly DriverStatusEntry[];
    favoriteModels: readonly FavoriteModelRef[];
    selectedDriverId: string;
    selectedModel?: string;
    reasoningEffort?: ReasoningEffort;
    approvalProfile: ApprovalProfile;
    executionMode: ExecutionMode;
    instanceName: string;
    worktreeBranch?: string;
    leftActionLabel: string;
    availableCommands?: readonly SlashCommandDescriptor[];
    skills?: readonly SlashCommandDescriptor[];
    onLeftAction: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavoriteModel: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: ReasoningEffort) => void;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    onOpenProvidersSettings: () => void;
    onSlashAction?: (action: NonNullable<TriggerSuggestion["action"]>) => void;
    onSearchWorkspaceFiles?: (query: string) => Promise<string[]>;
    onUploadAttachment?: (input: {
        name: string;
        mimeType: string;
        dataBase64: string;
    }) => Promise<AttachmentRecord>;
    onSend: (
        message: string,
        mode: InteractMode,
        attachments?: readonly AttachmentRecord[],
    ) => void;
    onAbort: () => void;
}

const HARNESS_SLASH_COMMANDS: readonly TriggerSuggestion[] = [
    {
        id: "cmd-compact",
        kind: "/",
        name: "/compact",
        description: "Compact conversation history to free context window",
        insertText: "/compact",
        action: "compact",
    },
    {
        id: "cmd-spawn",
        kind: "/",
        name: "/spawn",
        description: "Spawn a child subagent for delegated work",
        insertText: "/spawn",
        action: "spawn",
    },
    {
        id: "cmd-diff",
        kind: "/",
        name: "/diff",
        description: "Open the Diff panel to inspect workspace changes",
        insertText: "/diff",
        action: "diff",
    },
    {
        id: "cmd-memory",
        kind: "/",
        name: "/memory",
        description: "Browse and manage persistent Harness memories",
        insertText: "/memory",
        action: "memory",
    },
    {
        id: "cmd-rollback",
        kind: "/",
        name: "/rollback",
        description: "Restore conversation to the previous turn checkpoint",
        insertText: "/rollback",
        action: "rollback",
    },
    {
        id: "cmd-settings",
        kind: "/",
        name: "/settings",
        description: "Open Harness settings",
        insertText: "/settings",
        action: "settings",
    },
];

interface ActiveTrigger {
    kind: TriggerKind;
    query: string;
    start: number;
    end: number;
}

function detectTrigger(text: string, caret: number): ActiveTrigger | undefined {
    const before = text.slice(0, caret);
    const match = /(^|\s)([/$@])([^\s]*)$/u.exec(before);
    if (match === null) {
        return undefined;
    }
    const kind = match[2] as TriggerKind;
    const query = match[3] ?? "";
    const start = match.index + match[1].length;
    return { kind, query, start, end: caret };
}

function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = typeof reader.result === "string" ? reader.result : "";
            const comma = result.indexOf(",");
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new Error("Failed to read file"));
        reader.readAsDataURL(file);
    });
}

export function ChatComposer({
    draftKey,
    disabled,
    isRunning,
    canSteer,
    drivers,
    favoriteModels,
    selectedDriverId,
    selectedModel,
    reasoningEffort,
    approvalProfile,
    executionMode,
    instanceName,
    worktreeBranch,
    leftActionLabel,
    availableCommands = [],
    skills = [],
    onLeftAction,
    onSelectModel,
    onToggleFavoriteModel,
    onChangeReasoningEffort,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    onOpenProvidersSettings,
    onSlashAction,
    onSearchWorkspaceFiles,
    onUploadAttachment,
    onSend,
    onAbort,
}: ChatComposerProps) {
    const [draft, setDraft] = useState(() => loadThreadDraft(draftKey));
    const [caretPos, setCaretPos] = useState(() => loadThreadDraft(draftKey).length);
    const [modelPickerOpen, setModelPickerOpen] = useState(false);
    const [triggerDismissedAt, setTriggerDismissedAt] = useState<number | undefined>(undefined);
    const [triggerIndex, setTriggerIndex] = useState(0);
    const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const [attachments, setAttachments] = useState<AttachmentRecord[]>([]);
    const [uploading, setUploading] = useState(false);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const justEndedCompositionRef = useRef(false);
    const compositionTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useEffect(() => {
        const loaded = loadThreadDraft(draftKey);
        setDraft(loaded);
        setCaretPos(loaded.length);
        setAttachments([]);
        setTriggerDismissedAt(undefined);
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

    const activeTrigger = useMemo(() => {
        if (disabled) {
            return undefined;
        }
        const detected = detectTrigger(draft, caretPos);
        if (detected !== undefined && triggerDismissedAt === detected.start) {
            return undefined;
        }
        return detected;
    }, [draft, caretPos, disabled, triggerDismissedAt]);

    // Debounced @ file search
    useEffect(() => {
        if (activeTrigger?.kind !== "@" || onSearchWorkspaceFiles === undefined) {
            setFileSuggestions([]);
            setFilesLoading(false);
            return undefined;
        }
        let cancelled = false;
        setFilesLoading(true);
        const timer = setTimeout(() => {
            void onSearchWorkspaceFiles(activeTrigger.query)
                .then((files) => {
                    if (!cancelled) {
                        setFileSuggestions(files.slice(0, 12));
                    }
                })
                .catch(() => {
                    if (!cancelled) {
                        setFileSuggestions([]);
                    }
                })
                .finally(() => {
                    if (!cancelled) {
                        setFilesLoading(false);
                    }
                });
        }, 120);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [activeTrigger?.kind, activeTrigger?.query, onSearchWorkspaceFiles]);

    const triggerItems = useMemo<TriggerSuggestion[]>(() => {
        if (activeTrigger === undefined) {
            return [];
        }
        const needle = activeTrigger.query.toLowerCase();

        if (activeTrigger.kind === "/") {
            const seen = new Set<string>();
            const list: TriggerSuggestion[] = [];
            for (const builtIn of HARNESS_SLASH_COMMANDS) {
                seen.add(builtIn.name.toLowerCase());
                list.push(builtIn);
            }
            for (const cmd of availableCommands) {
                const name = cmd.name.startsWith("/") ? cmd.name : `/${cmd.name}`;
                if (seen.has(name.toLowerCase())) {
                    continue;
                }
                seen.add(name.toLowerCase());
                list.push({
                    id: `provider-cmd-${name}`,
                    kind: "/",
                    name,
                    description: cmd.description,
                    insertText: `${name} `,
                });
            }
            if (needle.length === 0) {
                return list;
            }
            return list.filter(
                (item) =>
                    item.name.toLowerCase().includes(needle) ||
                    item.description.toLowerCase().includes(needle),
            );
        }

        if (activeTrigger.kind === "$") {
            const list: TriggerSuggestion[] = skills.map((skill) => {
                const name = skill.name.startsWith("$") ? skill.name : `$${skill.name}`;
                return {
                    id: `skill-${name}`,
                    kind: "$",
                    name,
                    description: skill.description,
                    insertText: `${name} `,
                };
            });
            if (needle.length === 0) {
                return list;
            }
            return list.filter(
                (item) =>
                    item.name.toLowerCase().includes(needle) ||
                    item.description.toLowerCase().includes(needle),
            );
        }

        return fileSuggestions.map((filePath) => ({
            id: `file-${filePath}`,
            kind: "@",
            name: `@${filePath}`,
            description: "Attach workspace file reference",
            insertText: `@${filePath} `,
        }));
    }, [activeTrigger, availableCommands, skills, fileSuggestions]);

    useEffect(() => {
        setTriggerIndex(0);
    }, [activeTrigger?.kind, activeTrigger?.query]);

    const clampedTriggerIndex =
        triggerItems.length === 0 ? 0 : Math.min(triggerIndex, triggerItems.length - 1);

    const handleSelectTriggerItem = useStableCallback((item: TriggerSuggestion): void => {
        if (activeTrigger === undefined) {
            return;
        }
        const before = draft.slice(0, activeTrigger.start);
        const after = draft.slice(activeTrigger.end);

        if (item.action !== undefined && onSlashAction !== undefined) {
            const remaining = `${before}${after}`.trim();
            setDraft(remaining);
            setCaretPos(remaining.length);
            setTriggerDismissedAt(undefined);
            onSlashAction(item.action);
            return;
        }

        const nextText = `${before}${item.insertText}${after}`;
        const nextCaret = before.length + item.insertText.length;
        setDraft(nextText);
        setCaretPos(nextCaret);
        setTriggerDismissedAt(undefined);
        requestAnimationFrame(() => {
            if (textareaRef.current !== null) {
                textareaRef.current.focus();
                textareaRef.current.setSelectionRange(nextCaret, nextCaret);
            }
        });
    });

    const handleUploadFiles = useStableCallback(
        async (fileList: FileList | File[]): Promise<void> => {
            if (onUploadAttachment === undefined || disabled) {
                return;
            }
            const files = Array.from(fileList);
            if (files.length === 0) {
                return;
            }
            setUploading(true);
            try {
                for (const file of files) {
                    const dataBase64 = await fileToBase64(file);
                    const uploaded = await onUploadAttachment({
                        name: file.name || "attachment",
                        mimeType: file.type || "application/octet-stream",
                        dataBase64,
                    });
                    setAttachments((prev) => [...prev, uploaded]);
                }
            } finally {
                setUploading(false);
            }
        },
    );

    const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
        if (event.target.files !== null && event.target.files.length > 0) {
            void handleUploadFiles(event.target.files);
            event.target.value = "";
        }
    };

    const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
        if (onUploadAttachment === undefined || disabled) {
            return;
        }
        const files: File[] = [];
        for (const item of Array.from(event.clipboardData.items)) {
            if (item.kind === "file") {
                const file = item.getAsFile();
                if (file !== null) {
                    files.push(file);
                }
            }
        }
        if (files.length > 0) {
            event.preventDefault();
            void handleUploadFiles(files);
        }
    };

    const submitWithMode = useStableCallback((mode: InteractMode): void => {
        const trimmed = draft.trim();
        if ((trimmed.length === 0 && attachments.length === 0) || disabled) {
            return;
        }
        // Handle exact built-in slash command execution if typed directly
        if (attachments.length === 0 && onSlashAction !== undefined) {
            const matchedCmd = HARNESS_SLASH_COMMANDS.find(
                (cmd) => cmd.name.toLowerCase() === trimmed.toLowerCase(),
            );
            if (matchedCmd?.action !== undefined) {
                setDraft("");
                saveThreadDraft(draftKey, "");
                onSlashAction(matchedCmd.action);
                return;
            }
        }

        const currentAttachments = attachments.length > 0 ? [...attachments] : undefined;
        setDraft("");
        setAttachments([]);
        saveThreadDraft(draftKey, "");
        onSend(trimmed, mode, currentAttachments);
    });

    const handleKeyDown = useStableCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
        const isImeComposing =
            event.nativeEvent.isComposing ||
            event.keyCode === 229 ||
            justEndedCompositionRef.current;
        if (isImeComposing) {
            return;
        }

        if (activeTrigger !== undefined && triggerItems.length > 0) {
            if (event.key === "ArrowDown") {
                event.preventDefault();
                setTriggerIndex((prev) => (prev + 1) % triggerItems.length);
                return;
            }
            if (event.key === "ArrowUp") {
                event.preventDefault();
                setTriggerIndex((prev) => (prev - 1 + triggerItems.length) % triggerItems.length);
                return;
            }
            if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                event.preventDefault();
                const chosen = triggerItems[clampedTriggerIndex];
                if (chosen !== undefined) {
                    handleSelectTriggerItem(chosen);
                }
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setTriggerDismissedAt(activeTrigger.start);
                return;
            }
        }

        if (event.key !== "Enter" || event.shiftKey) {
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

    const activeDriver = useMemo(
        () => drivers.find((d) => d.config.id === selectedDriverId) ?? drivers[0],
        [drivers, selectedDriverId],
    );

    const modelLabel =
        selectedModel !== undefined && selectedModel.length > 0
            ? selectedModel
            : activeDriver?.config.model !== undefined && activeDriver.config.model.length > 0
              ? activeDriver.config.model
              : activeDriver !== undefined
                ? formatDriverLabel(activeDriver.config.driver)
                : "Default";

    const driverHint =
        activeDriver !== undefined
            ? `${activeDriver.config.name} ${activeDriver.config.command ?? ""}`
            : "";

    const canSubmit = (draft.trim().length > 0 || attachments.length > 0) && !disabled;

    return (
        <div className="composer-wrapper">
            <ComposerTriggerPopover
                open={activeTrigger !== undefined}
                kind={activeTrigger?.kind ?? "/"}
                query={activeTrigger?.query ?? ""}
                items={triggerItems}
                activeIndex={clampedTriggerIndex}
                loading={filesLoading}
                onHoverIndex={setTriggerIndex}
                onSelect={handleSelectTriggerItem}
            />

            <ModelPickerPopover
                open={modelPickerOpen}
                drivers={drivers}
                favoriteModels={favoriteModels}
                selectedDriverId={selectedDriverId}
                selectedModel={selectedModel}
                reasoningEffort={reasoningEffort}
                approvalProfile={approvalProfile}
                executionMode={executionMode}
                onClose={() => setModelPickerOpen(false)}
                onSelectModel={(driverId, model) => {
                    onSelectModel(driverId, model);
                }}
                onToggleFavorite={onToggleFavoriteModel}
                onChangeReasoningEffort={onChangeReasoningEffort}
                onChangeApprovalProfile={onChangeApprovalProfile}
                onChangeExecutionMode={onChangeExecutionMode}
                onOpenProvidersSettings={onOpenProvidersSettings}
            />

            <div className="composer-card">
                {attachments.length > 0 ? (
                    <div className="composer-attachments">
                        {attachments.map((att) => (
                            <span key={att.id} className="attachment-chip">
                                <PaperclipIcon size={11} />
                                <span className="mono">{att.name}</span>
                                <button
                                    type="button"
                                    className="attachment-chip-remove"
                                    aria-label={`Remove ${att.name}`}
                                    onClick={() =>
                                        setAttachments((prev) =>
                                            prev.filter((item) => item.id !== att.id),
                                        )
                                    }
                                >
                                    <XIcon size={11} />
                                </button>
                            </span>
                        ))}
                    </div>
                ) : null}

                <textarea
                    ref={textareaRef}
                    className="composer-textarea"
                    aria-label="Message prompt"
                    placeholder={
                        disabled
                            ? "This session has ended"
                            : "Ask anything... Type / commands, $ skills, or @ files"
                    }
                    value={draft}
                    disabled={disabled}
                    onChange={(event) => {
                        setDraft(event.target.value);
                        setCaretPos(event.target.selectionStart ?? event.target.value.length);
                        setTriggerDismissedAt(undefined);
                    }}
                    onSelect={(event) => {
                        const target = event.currentTarget;
                        setCaretPos(target.selectionStart ?? target.value.length);
                    }}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    rows={1}
                />

                <div className="composer-inner-bar">
                    <div className="composer-inner-left">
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

                        {onUploadAttachment !== undefined ? (
                            <>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    multiple
                                    style={{ display: "none" }}
                                    onChange={handleFileInputChange}
                                />
                                <button
                                    type="button"
                                    className="composer-icon-btn"
                                    aria-label="Attach file"
                                    title={uploading ? "Uploading..." : "Attach file"}
                                    disabled={disabled || uploading}
                                    onClick={() => fileInputRef.current?.click()}
                                >
                                    <PaperclipIcon size={14} />
                                </button>
                            </>
                        ) : null}

                        <button
                            type="button"
                            className={`composer-model-pill${modelPickerOpen ? " composer-model-pill--open" : ""}`}
                            aria-label="Select model and thinking level"
                            aria-expanded={modelPickerOpen}
                            disabled={disabled}
                            onClick={() => setModelPickerOpen((prev) => !prev)}
                        >
                            {activeDriver !== undefined ? (
                                <ProviderGlyph
                                    driver={activeDriver.config.driver}
                                    hint={driverHint}
                                    accountTag={activeDriver.config.accountTag}
                                    size={14}
                                />
                            ) : null}
                            <span className="composer-model-label">{modelLabel}</span>
                            {reasoningEffort !== undefined && reasoningEffort !== "none" ? (
                                <span className="composer-effort-tag">
                                    {formatReasoningEffortLabel(reasoningEffort)}
                                </span>
                            ) : null}
                            <ChevronDownIcon
                                size={12}
                                className={`chevron-rot${modelPickerOpen ? " chevron-rot--open" : ""}`}
                            />
                        </button>
                    </div>

                    <div className="composer-inner-right">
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

                <button
                    type="button"
                    className="composer-perm-summary"
                    aria-label="Permission and sandbox settings"
                    title="Change approval profile & execution sandbox"
                    disabled={disabled}
                    onClick={() => setModelPickerOpen(true)}
                >
                    <ShieldIcon size={12} />
                    <span>{formatApprovalProfileLabel(approvalProfile)}</span>
                    <span className="meta-dot">·</span>
                    <LockIcon size={11} />
                    <span>{executionMode === "devshell-strict" ? "Strict" : "Hybrid"}</span>
                </button>
            </div>
        </div>
    );
}
