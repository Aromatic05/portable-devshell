import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalProfile,
    type AttachmentRecord,
    type DriverStatusEntry,
    type ExecutionMode,
    type FavoriteModelRef,
    type GlobalSettings,
    type InteractMode,
    type ReasoningEffort,
    type SlashCommandDescriptor,
} from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type ChangeEvent,
    type ClipboardEvent,
    type DragEvent,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import {
    detectComposerTrigger,
    loadPromptHistory,
    pushPromptHistory,
    rankTriggerItems,
} from "../../lib/composerTrigger.js";
import { loadThreadDraft, saveThreadDraft } from "../../lib/drafts.js";
import {
    formatApprovalProfileLabel,
    formatDriverLabel,
    formatReasoningEffortLabel,
} from "../../lib/format.js";
import "../../styles/composer.css";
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
    type TriggerAction,
    type TriggerSourceBadge,
    type TriggerSuggestion,
} from "./ComposerTriggerPopover.js";
import { ComposerPermissionsPopover } from "./ComposerPermissionsPopover.js";
import { ModelPickerPopover } from "./ModelPickerPopover.js";

function formatExecutionModeSummaryLabel(mode: ExecutionMode): string {
    switch (mode) {
        case "devshell-strict":
            return "Full DevShell";
        case "devshell-disabled":
            return "DevShell Off";
        case "local-hybrid":
        default:
            return "Hybrid";
    }
}

export interface ChatComposerProps {
    draftKey: string;
    disabled: boolean;
    isRunning: boolean;
    canSteer: boolean;
    canRollback?: boolean;
    drivers: readonly DriverStatusEntry[];
    favoriteModels: readonly FavoriteModelRef[];
    selectedDriverId: string;
    selectedModel?: string;
    reasoningEffort?: ReasoningEffort;
    approvalProfile: ApprovalProfile;
    executionMode: ExecutionMode;
    globalSettings?: GlobalSettings;
    isRemoteWorkspace?: boolean;
    instanceName: string;
    worktreeBranch?: string;
    leftActionLabel: string;
    availableCommands?: readonly SlashCommandDescriptor[];
    skills?: readonly SlashCommandDescriptor[];
    branchSlot?: ReactNode;
    historyScopeKey?: string;
    onModelPickerOpenChange?: (open: boolean) => void;
    onLeftAction: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavoriteModel: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: ReasoningEffort) => void;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    onOpenProvidersSettings: () => void;
    onRefreshModels?: (driverInstanceId: string) => void | Promise<void>;
    onOpenUsage?: () => void;
    onClearThread?: () => void;
    onForkThread?: () => void;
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

interface BuiltInCommandSpec {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly action: TriggerAction;
    readonly threadOnly?: boolean;
    readonly requiresRollback?: boolean;
    readonly allowMidPrompt?: boolean;
    readonly argumentHint?: string;
}

const HARNESS_SLASH_SPECS: readonly BuiltInCommandSpec[] = [
    {
        id: "cmd-model",
        name: "/model",
        description: "Switch model, provider, and thinking level",
        action: "model",
        allowMidPrompt: true,
    },
    {
        id: "cmd-plan",
        name: "/plan",
        description: "Switch to Plan approval mode for read-only planning",
        action: "plan",
    },
    {
        id: "cmd-clear",
        name: "/clear",
        description: "Start a fresh session in this project",
        action: "clear",
        threadOnly: true,
    },
    {
        id: "cmd-fork",
        name: "/fork",
        description: "Fork this conversation into a new branch thread",
        action: "fork",
        threadOnly: true,
    },
    {
        id: "cmd-compact",
        name: "/compact",
        description: "Compact conversation history to free context window",
        action: "compact",
        threadOnly: true,
    },
    {
        id: "cmd-spawn",
        name: "/spawn",
        description: "Spawn a child subagent for delegated work",
        action: "spawn",
        threadOnly: true,
    },
    {
        id: "cmd-diff",
        name: "/diff",
        description: "Open the Diff panel to inspect workspace changes",
        action: "diff",
        threadOnly: true,
    },
    {
        id: "cmd-memory",
        name: "/memory",
        description: "Browse and manage persistent Harness memories",
        action: "memory",
    },
    {
        id: "cmd-rollback",
        name: "/rollback",
        description: "Restore conversation to the previous turn checkpoint",
        action: "rollback",
        threadOnly: true,
        requiresRollback: true,
    },
    {
        id: "cmd-usage",
        name: "/usage",
        description: "Inspect provider quota and token usage limits",
        action: "usage",
    },
    {
        id: "cmd-settings",
        name: "/settings",
        description: "Open Harness settings",
        action: "settings",
    },
];

const DRAFT_SAVE_DEBOUNCE_MS = 180;

// In-memory staged attachment cache keyed by draftKey (cleared on send)
const stagedAttachmentsByDraftKey = new Map<string, AttachmentRecord[]>();

function loadStagedAttachments(key: string): AttachmentRecord[] {
    const existing = stagedAttachmentsByDraftKey.get(key);
    return existing !== undefined ? [...existing] : [];
}

function saveStagedAttachments(key: string, next: readonly AttachmentRecord[]): void {
    if (next.length === 0) {
        stagedAttachmentsByDraftKey.delete(key);
    } else {
        stagedAttachmentsByDraftKey.set(key, [...next]);
    }
}

function formatFileSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) {
        return "";
    }
    if (bytes < 1024) {
        return `${Math.round(bytes)} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveSkillSourceBadge(skill: SlashCommandDescriptor): TriggerSourceBadge {
    switch (skill.scope) {
        case "repo":
            return "Repo";
        case "project":
            return "Project";
        case "personal":
            return "Personal";
        case "system":
            return "System";
        case "plugin":
            return "Plugin";
        case "provider":
            return "Provider";
        case "harness":
            return "Harness";
        default: {
            const path = skill.skillPath ?? "";
            if (path.startsWith("~") || path.includes("/.agents/") || path.includes("/.claude/")) {
                return "Personal";
            }
            return "Repo";
        }
    }
}

function normalizeSkillBareName(rawName: string): string {
    if (rawName.startsWith("/skill:")) {
        return rawName.slice("/skill:".length);
    }
    if (rawName.startsWith("$") || rawName.startsWith(":") || rawName.startsWith("/")) {
        return rawName.slice(1);
    }
    return rawName;
}

function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = typeof reader.result === "string" ? reader.result : "";
            const comma = result.indexOf(",");
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new Error(`Failed to read file "${file.name}"`));
        reader.readAsDataURL(file);
    });
}

function isImageAttachment(att: AttachmentRecord): boolean {
    return att.mimeType.toLowerCase().startsWith("image/");
}

export function ChatComposer({
    draftKey,
    disabled,
    isRunning,
    canSteer,
    canRollback = false,
    drivers,
    favoriteModels,
    selectedDriverId,
    selectedModel,
    reasoningEffort,
    approvalProfile,
    executionMode,
    globalSettings,
    isRemoteWorkspace = false,
    instanceName,
    worktreeBranch,
    leftActionLabel,
    availableCommands = [],
    skills = [],
    branchSlot,
    historyScopeKey,
    onModelPickerOpenChange,
    onLeftAction,
    onSelectModel,
    onToggleFavoriteModel,
    onChangeReasoningEffort,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    onOpenProvidersSettings,
    onRefreshModels,
    onOpenUsage,
    onClearThread,
    onForkThread,
    onSlashAction,
    onSearchWorkspaceFiles,
    onUploadAttachment,
    onSend,
    onAbort,
}: ChatComposerProps) {
    const triggerListboxId = `composer-trigger-${useId()}`;
    const [draft, setDraft] = useState(() => loadThreadDraft(draftKey));
    const [caretPos, setCaretPos] = useState(() => loadThreadDraft(draftKey).length);
    const [modelPickerOpen, setModelPickerOpen] = useState(false);
    const [permPopoverOpen, setPermPopoverOpen] = useState(false);
    const [triggerDismissedAt, setTriggerDismissedAt] = useState<number | undefined>(undefined);
    const [triggerIndex, setTriggerIndex] = useState(0);
    const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const [attachments, setAttachments] = useState<AttachmentRecord[]>(() =>
        loadStagedAttachments(draftKey),
    );
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState<string | undefined>(undefined);
    const [isComposing, setIsComposing] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
        typeof window !== "undefined" ? window.innerWidth <= 520 : false,
    );

    useEffect(() => {
        if (typeof window === "undefined") {
            return undefined;
        }
        const handleResize = (): void => {
            setIsNarrowViewport(window.innerWidth <= 520);
        };
        window.addEventListener("resize", handleResize);
        return () => window.removeEventListener("resize", handleResize);
    }, []);

    const wrapperRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const dragDepthRef = useRef(0);
    const activeUploadsByKeyRef = useRef<Map<string, number>>(new Map());

    // Debounced draft persistence refs
    const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const prevDraftKeyRef = useRef(draftKey);
    const latestDraftRef = useRef<{ key: string; value: string }>({ key: draftKey, value: draft });
    if (prevDraftKeyRef.current === draftKey) {
        latestDraftRef.current = { key: draftKey, value: draft };
    }

    // Prompt history browsing state
    const historyIndexRef = useRef<number | null>(null);
    const historySnapshotRef = useRef<string[]>([]);
    const unsentDraftRef = useRef<string>("");

    const flushDraftNow = useStableCallback((key: string, value: string): void => {
        if (draftSaveTimerRef.current !== undefined) {
            clearTimeout(draftSaveTimerRef.current);
            draftSaveTimerRef.current = undefined;
        }
        saveThreadDraft(key, value);
    });

    const updateCurrentAttachments = useStableCallback(
        (updater: (prev: AttachmentRecord[]) => AttachmentRecord[]): void => {
            const key = prevDraftKeyRef.current;
            setAttachments((prev) => {
                const next = updater(prev);
                saveStagedAttachments(key, next);
                return next;
            });
        },
    );

    // Flush pending draft synchronously on unmount
    useEffect(() => {
        return () => {
            if (draftSaveTimerRef.current !== undefined) {
                const pending = latestDraftRef.current;
                saveThreadDraft(pending.key, pending.value);
                clearTimeout(draftSaveTimerRef.current);
                draftSaveTimerRef.current = undefined;
            }
        };
    }, []);

    // Switch draft & restore per-draftKey staged attachments ONLY when draftKey changes
    useEffect(() => {
        if (prevDraftKeyRef.current !== draftKey) {
            // Flush pending save for previous draftKey synchronously BEFORE clearing timer
            if (draftSaveTimerRef.current !== undefined) {
                saveThreadDraft(prevDraftKeyRef.current, latestDraftRef.current.value);
                clearTimeout(draftSaveTimerRef.current);
                draftSaveTimerRef.current = undefined;
            }
            prevDraftKeyRef.current = draftKey;
            const loaded = loadThreadDraft(draftKey);
            latestDraftRef.current = { key: draftKey, value: loaded };
            setDraft(loaded);
            setCaretPos(loaded.length);
            setAttachments(loadStagedAttachments(draftKey));
            setUploading((activeUploadsByKeyRef.current.get(draftKey) ?? 0) > 0);
            setUploadError(undefined);
            setTriggerDismissedAt(undefined);
            historyIndexRef.current = null;
        }
    }, [draftKey]);

    // Focus textarea when switching draftKey or becoming enabled
    useEffect(() => {
        if (!disabled) {
            textareaRef.current?.focus();
        }
    }, [draftKey, disabled]);

    // Debounced saveThreadDraft (180ms)
    useEffect(() => {
        if (prevDraftKeyRef.current !== draftKey) {
            return undefined;
        }
        if (draftSaveTimerRef.current !== undefined) {
            clearTimeout(draftSaveTimerRef.current);
        }
        draftSaveTimerRef.current = setTimeout(() => {
            saveThreadDraft(draftKey, draft);
            draftSaveTimerRef.current = undefined;
        }, DRAFT_SAVE_DEBOUNCE_MS);
        return () => {
            if (draftSaveTimerRef.current !== undefined) {
                clearTimeout(draftSaveTimerRef.current);
                draftSaveTimerRef.current = undefined;
            }
        };
    }, [draftKey, draft]);

    // Auto-size composer textarea
    useEffect(() => {
        const el = textareaRef.current;
        if (el === null) {
            return;
        }
        if (draft.length === 0) {
            el.style.height = "";
            return;
        }
        el.style.height = "auto";
        el.style.height = `${Math.min(200, Math.max(48, el.scrollHeight))}px`;
    }, [draft]);

    const activeDriver = useMemo(
        () => drivers.find((d) => d.config.id === selectedDriverId) ?? drivers[0],
        [drivers, selectedDriverId],
    );

    const isLaunchpad = draftKey === "launchpad";

    const activeTrigger = useMemo(() => {
        if (disabled) {
            return undefined;
        }
        const detected = detectComposerTrigger(draft, caretPos);
        if (detected !== undefined && triggerDismissedAt === detected.start) {
            return undefined;
        }
        return detected;
    }, [draft, caretPos, disabled, triggerDismissedAt]);

    // Ensure ModelPickerPopover, ComposerPermissionsPopover, and inline TriggerPopover never overlap
    useEffect(() => {
        if (activeTrigger !== undefined && modelPickerOpen) {
            setModelPickerOpen(false);
            onModelPickerOpenChange?.(false);
        }
        if (activeTrigger !== undefined && permPopoverOpen) {
            setPermPopoverOpen(false);
        }
    }, [activeTrigger, modelPickerOpen, permPopoverOpen, onModelPickerOpenChange]);

    const openModelPicker = useStableCallback((): void => {
        if (activeTrigger !== undefined) {
            setTriggerDismissedAt(activeTrigger.start);
        }
        setPermPopoverOpen(false);
        setModelPickerOpen(true);
        onModelPickerOpenChange?.(true);
    });

    const toggleModelPicker = useStableCallback((): void => {
        setModelPickerOpen((prev) => {
            const next = !prev;
            if (next) {
                setPermPopoverOpen(false);
                if (activeTrigger !== undefined) {
                    setTriggerDismissedAt(activeTrigger.start);
                }
            }
            onModelPickerOpenChange?.(next);
            return next;
        });
    });

    const togglePermPopover = useStableCallback((): void => {
        setPermPopoverOpen((prev) => {
            const next = !prev;
            if (next) {
                if (modelPickerOpen) {
                    setModelPickerOpen(false);
                    onModelPickerOpenChange?.(false);
                }
                if (activeTrigger !== undefined) {
                    setTriggerDismissedAt(activeTrigger.start);
                }
            }
            return next;
        });
    });

    // Debounced @ file search (suppressed during IME composition)
    useEffect(() => {
        if (activeTrigger?.kind !== "@" || onSearchWorkspaceFiles === undefined || isComposing) {
            if (activeTrigger?.kind !== "@") {
                setFileSuggestions([]);
            }
            setFilesLoading(false);
            return undefined;
        }
        let cancelled = false;
        setFilesLoading(true);
        const timer = setTimeout(() => {
            void onSearchWorkspaceFiles(activeTrigger.query)
                .then((files) => {
                    if (!cancelled) {
                        setFileSuggestions(files.slice(0, 16));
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
    }, [activeTrigger?.kind, activeTrigger?.query, onSearchWorkspaceFiles, isComposing]);

    // Merge workspace/personal skills + activeDriver.skills cleanly
    const mergedSkills = useMemo<SlashCommandDescriptor[]>(() => {
        const seen = new Set<string>();
        const list: SlashCommandDescriptor[] = [];
        const addSkill = (skill: SlashCommandDescriptor): void => {
            const bare = normalizeSkillBareName(skill.name).toLowerCase();
            if (bare.length === 0 || seen.has(bare)) {
                return;
            }
            seen.add(bare);
            list.push(skill);
        };
        for (const skill of skills) {
            addSkill(skill);
        }
        if (activeDriver?.skills !== undefined) {
            for (const skill of activeDriver.skills) {
                addSkill(skill);
            }
        }
        return list;
    }, [skills, activeDriver?.skills]);

    // Context-gated built-in Harness slash commands
    const enabledBuiltInCommands = useMemo<TriggerSuggestion[]>(() => {
        if (disabled) {
            return [];
        }
        const list: TriggerSuggestion[] = [];
        for (const spec of HARNESS_SLASH_SPECS) {
            if (spec.threadOnly === true && isLaunchpad) {
                continue;
            }
            if (spec.requiresRollback === true && !canRollback) {
                continue;
            }
            list.push({
                id: spec.id,
                kind: "/",
                name: spec.name,
                description: spec.description,
                insertText: spec.name,
                action: spec.action,
                sourceBadge: "Harness",
                sourceGroup: "built-in",
                argumentHint: spec.argumentHint,
            });
        }
        return list;
    }, [disabled, isLaunchpad, canRollback]);

    const triggerItems = useMemo<TriggerSuggestion[]>(() => {
        if (activeTrigger === undefined) {
            return [];
        }

        if (activeTrigger.kind === "/") {
            const seen = new Set<string>();
            const list: TriggerSuggestion[] = [];

            if (activeTrigger.isAtPromptStart) {
                for (const builtIn of enabledBuiltInCommands) {
                    seen.add(builtIn.name.toLowerCase());
                    list.push(builtIn);
                }

                // Merge live thread commands + probed/cached driver commands
                const providerCommands: SlashCommandDescriptor[] = [
                    ...availableCommands,
                    ...(activeDriver?.commands ?? []),
                ];
                for (const cmd of providerCommands) {
                    const normalized = cmd.name.startsWith("/") ? cmd.name : `/${cmd.name}`;
                    const key = normalized.toLowerCase();
                    if (seen.has(key)) {
                        continue;
                    }
                    seen.add(key);
                    list.push({
                        id: `provider-cmd-${key}`,
                        kind: "/",
                        name: normalized,
                        description: cmd.description,
                        insertText: `${normalized} `,
                        sourceBadge: "Provider",
                        sourceGroup: "provider",
                        argumentHint: cmd.argumentHint,
                    });
                }
            } else {
                // Mid-prompt `/`: only `/model` + fused skills
                const modelCmd = enabledBuiltInCommands.find((cmd) => cmd.action === "model");
                if (modelCmd !== undefined) {
                    seen.add(modelCmd.name.toLowerCase());
                    list.push(modelCmd);
                }
            }

            // Fuse workspace & personal skills into `/` as `/skill:<name>`
            for (const skill of mergedSkills) {
                const bare = normalizeSkillBareName(skill.name);
                const slashName = `/skill:${bare}`;
                const key = slashName.toLowerCase();
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                list.push({
                    id: `slash-skill-${bare}`,
                    kind: "/",
                    name: slashName,
                    description: skill.description,
                    insertText: `${slashName} `,
                    sourceBadge: resolveSkillSourceBadge(skill),
                    sourceGroup: "skill",
                    argumentHint: skill.argumentHint,
                    searchAliases: [bare, `$${bare}`],
                });
            }

            return rankTriggerItems(list, activeTrigger.query);
        }

        if (activeTrigger.kind === "$") {
            const sigil = activeTrigger.triggerChar === ":" ? ":" : "$";
            const list: TriggerSuggestion[] = mergedSkills.map((skill) => {
                const bare = normalizeSkillBareName(skill.name);
                return {
                    id: `skill-${bare}`,
                    kind: "$",
                    name: `${sigil}${bare}`,
                    description: skill.description,
                    insertText: `${sigil}${bare} `,
                    sourceBadge: resolveSkillSourceBadge(skill),
                    sourceGroup: "skill",
                    argumentHint: skill.argumentHint,
                    searchAliases: [bare],
                };
            });
            return rankTriggerItems(list, activeTrigger.query);
        }

        const fileItems: TriggerSuggestion[] = fileSuggestions.map((filePath) => ({
            id: `file-${filePath}`,
            kind: "@",
            name: `@${filePath}`,
            description: "Attach workspace file reference",
            insertText: `@${filePath} `,
            sourceGroup: "file",
        }));
        return rankTriggerItems(fileItems, activeTrigger.query);
    }, [
        activeTrigger,
        enabledBuiltInCommands,
        availableCommands,
        activeDriver?.commands,
        mergedSkills,
        fileSuggestions,
    ]);

    useEffect(() => {
        setTriggerIndex(0);
    }, [activeTrigger?.kind, activeTrigger?.triggerChar, activeTrigger?.query]);

    const clampedTriggerIndex =
        triggerItems.length === 0 ? 0 : Math.min(triggerIndex, triggerItems.length - 1);

    const executeBuiltInAction = useStableCallback((action: TriggerAction): void => {
        switch (action) {
            case "model":
                openModelPicker();
                return;
            case "plan":
                onChangeApprovalProfile("plan");
                return;
            case "clear":
                if (onClearThread !== undefined) {
                    onClearThread();
                } else {
                    onSlashAction?.("clear");
                }
                return;
            case "fork":
                if (onForkThread !== undefined) {
                    onForkThread();
                } else {
                    onSlashAction?.("fork");
                }
                return;
            case "usage":
                if (onOpenUsage !== undefined) {
                    onOpenUsage();
                } else {
                    onSlashAction?.("usage");
                }
                return;
            default:
                onSlashAction?.(action);
        }
    });

    const handleSelectTriggerItem = useStableCallback((item: TriggerSuggestion): void => {
        if (activeTrigger === undefined) {
            return;
        }
        const before = draft.slice(0, activeTrigger.start);
        const after = draft.slice(activeTrigger.end);

        if (item.action !== undefined) {
            const remaining = `${before}${after}`.trim();
            setDraft(remaining);
            setCaretPos(remaining.length);
            setTriggerDismissedAt(undefined);
            executeBuiltInAction(item.action);
            return;
        }

        // Swallow duplicate trailing space if the text after the trigger already begins with one
        const insertion =
            item.insertText.endsWith(" ") && after.startsWith(" ")
                ? item.insertText.slice(0, -1)
                : item.insertText;
        const nextText = `${before}${insertion}${after}`;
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
            const uploadDraftKey = draftKey;
            const prevCount = activeUploadsByKeyRef.current.get(uploadDraftKey) ?? 0;
            activeUploadsByKeyRef.current.set(uploadDraftKey, prevCount + 1);
            if (prevDraftKeyRef.current === uploadDraftKey) {
                setUploading(true);
                setUploadError(undefined);
            }
            try {
                for (const file of files) {
                    const dataBase64 = await fileToBase64(file);
                    const uploaded = await onUploadAttachment({
                        name: file.name || "attachment",
                        mimeType: file.type || "application/octet-stream",
                        dataBase64,
                    });
                    const updatedForKey = [...loadStagedAttachments(uploadDraftKey), uploaded];
                    saveStagedAttachments(uploadDraftKey, updatedForKey);
                    if (prevDraftKeyRef.current === uploadDraftKey) {
                        setAttachments(updatedForKey);
                    }
                }
            } catch (error) {
                if (prevDraftKeyRef.current === uploadDraftKey) {
                    const detail =
                        error instanceof Error && error.message.trim().length > 0
                            ? error.message
                            : "Failed to upload attachment.";
                    setUploadError(detail);
                }
            } finally {
                const remaining = (activeUploadsByKeyRef.current.get(uploadDraftKey) ?? 1) - 1;
                if (remaining <= 0) {
                    activeUploadsByKeyRef.current.delete(uploadDraftKey);
                } else {
                    activeUploadsByKeyRef.current.set(uploadDraftKey, remaining);
                }
                if (prevDraftKeyRef.current === uploadDraftKey) {
                    setUploading(remaining > 0);
                }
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

    const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
        if (onUploadAttachment === undefined || disabled) {
            return;
        }
        if (!Array.from(event.dataTransfer.types).includes("Files")) {
            return;
        }
        event.preventDefault();
        dragDepthRef.current += 1;
        setIsDragOver(true);
    };

    const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
        if (onUploadAttachment === undefined || disabled) {
            return;
        }
        if (!Array.from(event.dataTransfer.types).includes("Files")) {
            return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
    };

    const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
        if (onUploadAttachment === undefined || disabled) {
            return;
        }
        event.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
            setIsDragOver(false);
        }
    };

    const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
        if (onUploadAttachment === undefined || disabled) {
            return;
        }
        event.preventDefault();
        dragDepthRef.current = 0;
        setIsDragOver(false);
        if (event.dataTransfer.files.length > 0) {
            void handleUploadFiles(event.dataTransfer.files);
        }
    };

    const submitWithMode = useStableCallback((mode: InteractMode): void => {
        const trimmed = draft.trim();
        if ((trimmed.length === 0 && attachments.length === 0) || disabled) {
            return;
        }

        // Handle exact built-in slash command execution if typed directly
        if (attachments.length === 0) {
            const matchedCmd = enabledBuiltInCommands.find(
                (cmd) => cmd.name.toLowerCase() === trimmed.toLowerCase(),
            );
            if (matchedCmd?.action !== undefined) {
                setDraft("");
                setCaretPos(0);
                historyIndexRef.current = null;
                flushDraftNow(draftKey, "");
                executeBuiltInAction(matchedCmd.action);
                return;
            }
        }

        if (trimmed.length > 0) {
            pushPromptHistory(trimmed, historyScopeKey);
        }

        const currentAttachments = attachments.length > 0 ? [...attachments] : undefined;
        setDraft("");
        setCaretPos(0);
        setAttachments([]);
        saveStagedAttachments(draftKey, []);
        setUploadError(undefined);
        historyIndexRef.current = null;
        flushDraftNow(draftKey, "");
        onSend(trimmed, mode, currentAttachments);
    });

    const handleKeyDown = useStableCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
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
                if (event.repeat) {
                    event.preventDefault();
                    return;
                }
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

        // Prompt history recall (ArrowUp on line 1 or empty; ArrowDown moves forward back to unsent draft)
        if (
            event.key === "ArrowUp" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
        ) {
            const target = event.currentTarget;
            const selStart = target.selectionStart ?? 0;
            const selEnd = target.selectionEnd ?? 0;
            const onFirstLine = selStart === selEnd && !draft.slice(0, selStart).includes("\n");
            if (onFirstLine) {
                if (historyIndexRef.current === null) {
                    const history = loadPromptHistory(historyScopeKey);
                    if (history.length > 0) {
                        event.preventDefault();
                        historySnapshotRef.current = history;
                        unsentDraftRef.current = draft;
                        const nextIdx = history.length - 1;
                        historyIndexRef.current = nextIdx;
                        const recalled = history[nextIdx] ?? "";
                        setDraft(recalled);
                        setCaretPos(recalled.length);
                        requestAnimationFrame(() => {
                            textareaRef.current?.setSelectionRange(
                                recalled.length,
                                recalled.length,
                            );
                        });
                        return;
                    }
                } else if (historyIndexRef.current > 0) {
                    event.preventDefault();
                    const nextIdx = historyIndexRef.current - 1;
                    historyIndexRef.current = nextIdx;
                    const recalled = historySnapshotRef.current[nextIdx] ?? "";
                    setDraft(recalled);
                    setCaretPos(recalled.length);
                    requestAnimationFrame(() => {
                        textareaRef.current?.setSelectionRange(recalled.length, recalled.length);
                    });
                    return;
                }
            }
        }

        if (
            event.key === "ArrowDown" &&
            historyIndexRef.current !== null &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
        ) {
            const target = event.currentTarget;
            const selStart = target.selectionStart ?? draft.length;
            const selEnd = target.selectionEnd ?? draft.length;
            const onLastLine = selStart === selEnd && !draft.slice(selEnd).includes("\n");
            if (onLastLine) {
                event.preventDefault();
                const nextIdx = historyIndexRef.current + 1;
                if (nextIdx >= historySnapshotRef.current.length) {
                    historyIndexRef.current = null;
                    const restored = unsentDraftRef.current;
                    setDraft(restored);
                    setCaretPos(restored.length);
                    requestAnimationFrame(() => {
                        textareaRef.current?.setSelectionRange(restored.length, restored.length);
                    });
                } else {
                    historyIndexRef.current = nextIdx;
                    const recalled = historySnapshotRef.current[nextIdx] ?? "";
                    setDraft(recalled);
                    setCaretPos(recalled.length);
                    requestAnimationFrame(() => {
                        textareaRef.current?.setSelectionRange(recalled.length, recalled.length);
                    });
                }
                return;
            }
        }

        if (event.key !== "Enter") {
            return;
        }
        const effectiveSettings = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
        const sendShortcut = effectiveSettings.sendShortcut;
        const followUpBehavior = effectiveSettings.followUpBehavior;
        const hasMod = event.metaKey || event.ctrlKey;

        if (sendShortcut === "mod-enter") {
            if (!hasMod) {
                return;
            }
        } else if (sendShortcut === "mod-enter-multiline") {
            if (draft.includes("\n")) {
                if (!hasMod) {
                    return;
                }
            } else if (event.shiftKey) {
                return;
            }
        } else if (event.shiftKey) {
            return;
        }

        if (event.repeat) {
            event.preventDefault();
            return;
        }
        event.preventDefault();

        const primaryRunningMode: InteractMode =
            followUpBehavior === "steer" && canSteer ? "steer" : "followUp";
        const alternateRunningMode: InteractMode =
            primaryRunningMode === "steer" ? "followUp" : canSteer ? "steer" : "followUp";

        if (event.altKey) {
            submitWithMode(isRunning ? alternateRunningMode : "followUp");
            return;
        }
        const defaultMode: InteractMode = isRunning ? primaryRunningMode : "followUp";
        submitWithMode(defaultMode);
    });

    const effectiveGlobalSettings = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const primaryRunningMode: InteractMode =
        effectiveGlobalSettings.followUpBehavior === "steer" && canSteer ? "steer" : "followUp";

    const handleSendClick = useStableCallback((): void => {
        const defaultMode: InteractMode = isRunning ? primaryRunningMode : "followUp";
        submitWithMode(defaultMode);
    });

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
    const showSteerHint = isRunning && draft.trim().length > 0;
    const sendKeyHint =
        effectiveGlobalSettings.sendShortcut === "mod-enter" ||
        (effectiveGlobalSettings.sendShortcut === "mod-enter-multiline" && draft.includes("\n"))
            ? "⌘/Ctrl+Enter"
            : "Enter";
    const altKeyHint =
        effectiveGlobalSettings.sendShortcut === "mod-enter" ? "⌘/Ctrl+Alt+Enter" : "Alt+Enter";
    const isCustomPermissions =
        approvalProfile !== effectiveGlobalSettings.defaultApprovalProfile ||
        executionMode !== effectiveGlobalSettings.defaultExecutionMode;

    return (
        <div ref={wrapperRef} className="composer-wrapper">
            <ComposerTriggerPopover
                id={triggerListboxId}
                open={activeTrigger !== undefined}
                kind={activeTrigger?.kind ?? "/"}
                triggerChar={activeTrigger?.triggerChar}
                query={activeTrigger?.query ?? ""}
                items={triggerItems}
                activeIndex={clampedTriggerIndex}
                loading={filesLoading}
                anchorRef={wrapperRef}
                onHoverIndex={setTriggerIndex}
                onSelect={handleSelectTriggerItem}
                onDismiss={() => {
                    if (activeTrigger !== undefined) {
                        setTriggerDismissedAt(activeTrigger.start);
                    }
                }}
            />

            <ComposerPermissionsPopover
                open={permPopoverOpen}
                approvalProfile={approvalProfile}
                executionMode={executionMode}
                supportsStrictMode={activeDriver?.capabilities.disableBuiltinTools === true}
                isRemoteWorkspace={isRemoteWorkspace}
                onClose={() => setPermPopoverOpen(false)}
                onChangeApprovalProfile={onChangeApprovalProfile}
                onChangeExecutionMode={onChangeExecutionMode}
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
                onClose={() => {
                    setModelPickerOpen(false);
                    onModelPickerOpenChange?.(false);
                }}
                onSelectModel={(driverId, model) => {
                    onSelectModel(driverId, model);
                }}
                onToggleFavorite={onToggleFavoriteModel}
                onChangeReasoningEffort={onChangeReasoningEffort}
                onChangeApprovalProfile={onChangeApprovalProfile}
                onChangeExecutionMode={onChangeExecutionMode}
                onOpenProvidersSettings={onOpenProvidersSettings}
                onRefreshModels={onRefreshModels}
            />

            <div
                className={`composer-card${isDragOver ? " composer-card--drag-over" : ""}`}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
            >
                {isDragOver ? (
                    <div className="composer-drop-overlay" data-testid="composer-drop-overlay">
                        <PaperclipIcon size={16} />
                        <span>Drop files to attach</span>
                    </div>
                ) : null}

                {uploadError !== undefined ? (
                    <div
                        className="composer-upload-error"
                        role="alert"
                        data-testid="composer-upload-error"
                    >
                        <span>{uploadError}</span>
                        <button
                            type="button"
                            className="composer-upload-error-dismiss"
                            aria-label="Dismiss upload error"
                            onClick={() => setUploadError(undefined)}
                        >
                            <XIcon size={12} />
                        </button>
                    </div>
                ) : null}

                {attachments.length > 0 ? (
                    <div className="composer-attachments">
                        {attachments.map((att) => {
                            const thumbSrc = att.previewDataUrl ?? att.url;
                            const showImageThumb =
                                isImageAttachment(att) &&
                                thumbSrc !== undefined &&
                                thumbSrc.length > 0;
                            const sizeText = formatFileSize(att.size);
                            return (
                                <span
                                    key={att.id}
                                    className={`attachment-chip${showImageThumb ? " attachment-chip--image" : ""}`}
                                >
                                    {showImageThumb ? (
                                        <img
                                            src={thumbSrc}
                                            alt={att.name}
                                            className="attachment-thumb"
                                        />
                                    ) : (
                                        <PaperclipIcon size={11} />
                                    )}
                                    <span className="attachment-meta">
                                        <span className="attachment-name mono" title={att.name}>
                                            {att.name}
                                        </span>
                                        {sizeText.length > 0 ? (
                                            <span className="attachment-size tabular-nums">
                                                {sizeText}
                                            </span>
                                        ) : null}
                                    </span>
                                    <button
                                        type="button"
                                        className="attachment-chip-remove"
                                        aria-label={`Remove ${att.name}`}
                                        onClick={() =>
                                            updateCurrentAttachments((prev) =>
                                                prev.filter((item) => item.id !== att.id),
                                            )
                                        }
                                    >
                                        <XIcon size={11} />
                                    </button>
                                </span>
                            );
                        })}
                    </div>
                ) : null}

                <textarea
                    ref={textareaRef}
                    className="composer-textarea"
                    aria-label="Message prompt"
                    aria-controls={activeTrigger !== undefined ? triggerListboxId : undefined}
                    aria-activedescendant={
                        activeTrigger !== undefined && triggerItems.length > 0
                            ? `${triggerListboxId}-opt-${clampedTriggerIndex}`
                            : undefined
                    }
                    placeholder={
                        disabled
                            ? "This session has ended"
                            : isNarrowViewport
                              ? "Ask anything... (/, $, @)"
                              : "Ask anything... Type / commands, $ skills, or @ files"
                    }
                    value={draft}
                    disabled={disabled}
                    onChange={(event) => {
                        historyIndexRef.current = null;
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
                    onCompositionStart={() => setIsComposing(true)}
                    onCompositionEnd={() => setIsComposing(false)}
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
                            data-model-picker-trigger="true"
                            aria-label="Select model and thinking level"
                            aria-expanded={modelPickerOpen}
                            disabled={disabled}
                            onClick={toggleModelPicker}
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
                                className={`chevron-rot chevron-rot--down${modelPickerOpen ? " chevron-rot--flip" : ""}`}
                            />
                        </button>
                    </div>

                    <div className="composer-inner-right">
                        {showSteerHint ? (
                            <span className="composer-steer-hint">
                                {primaryRunningMode === "steer"
                                    ? `${sendKeyHint} to steer · ${altKeyHint} to queue`
                                    : canSteer
                                      ? `${sendKeyHint} to queue · ${altKeyHint} to steer`
                                      : `${sendKeyHint} to queue`}
                            </span>
                        ) : null}

                        {isRunning ? (
                            <button
                                type="button"
                                className="composer-circle-btn composer-circle-btn--stop"
                                aria-label="Stop active run"
                                title="Stop active run"
                                onClick={onAbort}
                            >
                                <StopIcon size={12} />
                            </button>
                        ) : null}

                        <button
                            type="button"
                            className="composer-circle-btn composer-circle-btn--send"
                            aria-label={
                                isRunning && primaryRunningMode === "steer"
                                    ? "Steer run"
                                    : "Send message"
                            }
                            title={
                                isRunning && primaryRunningMode === "steer"
                                    ? `Steer active run (${sendKeyHint})`
                                    : isRunning
                                      ? `Queue follow-up (${sendKeyHint})`
                                      : `Send message (${sendKeyHint})`
                            }
                            disabled={!canSubmit}
                            onClick={handleSendClick}
                        >
                            <ArrowUpIcon size={15} />
                        </button>
                    </div>
                </div>
            </div>

            <div className="composer-below-row">
                <div className="composer-below-left">
                    {branchSlot !== undefined ? (
                        branchSlot
                    ) : (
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
                    )}
                </div>

                <button
                    type="button"
                    className={`composer-perm-summary${isCustomPermissions ? " composer-perm-summary--custom" : ""}${permPopoverOpen ? " composer-perm-summary--open" : ""}`}
                    data-perm-popover-trigger="true"
                    data-testid="composer-perm-summary"
                    aria-label="Permission and sandbox settings"
                    aria-expanded={permPopoverOpen}
                    title={
                        isCustomPermissions
                            ? "Custom permissions & DevShell mode (differs from global defaults)"
                            : "Change approval profile & DevShell tools mode"
                    }
                    disabled={disabled}
                    onClick={togglePermPopover}
                >
                    <ShieldIcon size={12} />
                    <span>{formatApprovalProfileLabel(approvalProfile)}</span>
                    <span className="meta-dot">·</span>
                    <LockIcon size={11} />
                    <span>{formatExecutionModeSummaryLabel(executionMode)}</span>
                </button>
            </div>
        </div>
    );
}
