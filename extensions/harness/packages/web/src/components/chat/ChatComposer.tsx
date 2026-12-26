import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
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
import * as Fmt from "../../lib/format.js";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";
import { parseTable, useDebouncedQuery } from "../ui/Primitives.js";
import { ComposerPermissionsPopover } from "./ComposerPermissionsPopover.js";
import {
    ComposerTriggerPopover,
    type TriggerAction,
    type TriggerSourceBadge,
    type TriggerSuggestion,
} from "./ComposerTriggerPopover.js";
import { ModelPickerPopover } from "./ModelPickerPopover.js";

export interface ChatComposerProps {
    draftKey: string;
    disabled: boolean;
    isRunning: boolean;
    canSteer: boolean;
    canRollback?: boolean;
    drivers: readonly C.DriverStatusEntry[];
    favoriteModels: readonly C.FavoriteModelRef[];
    selectedDriverId: string;
    selectedModel?: string;
    reasoningEffort?: C.ReasoningEffort;
    approvalProfile: C.ApprovalProfile;
    executionMode: C.ExecutionMode;
    globalSettings?: C.GlobalSettings;
    isRemoteWorkspace?: boolean;
    instanceName: string;
    worktreeBranch?: string;
    leftActionLabel: string;
    availableCommands?: readonly C.SlashCommandDescriptor[];
    skills?: readonly C.SlashCommandDescriptor[];
    branchSlot?: ReactNode;
    historyScopeKey?: string;
    onModelPickerOpenChange?: (open: boolean) => void;
    onLeftAction: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavoriteModel: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: C.ReasoningEffort) => void;
    onChangeApprovalProfile: (profile: C.ApprovalProfile) => void;
    onChangeExecutionMode: (mode: C.ExecutionMode) => void;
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
    }) => Promise<C.AttachmentRecord>;
    onSend: (
        message: string,
        mode: C.InteractMode,
        attachments?: readonly C.AttachmentRecord[],
    ) => void;
    onAbort: () => void;
}

const SLASH_SPECS = parseTable(`
/model|Switch model, provider, and thinking level|model|
/plan|Switch to Plan approval mode for read-only planning|plan|
/clear|Start a fresh session in this project|clear|t
/fork|Fork this conversation into a new branch thread|fork|t
/compact|Compact conversation history to free context window|compact|t
/spawn|Spawn a child subagent for delegated work|spawn|t
/diff|Open the Diff panel to inspect workspace changes|diff|t
/memory|Browse and manage persistent Harness memories|memory|
/rollback|Restore conversation to the previous turn checkpoint|rollback|tr
/usage|Inspect provider quota and token usage limits|usage|
/settings|Open Harness settings|settings|
`);

const SCOPE_BADGE: Record<string, TriggerSourceBadge> = {
    repo: "Repo",
    project: "Project",
    personal: "Personal",
    system: "System",
    plugin: "Plugin",
    provider: "Provider",
    harness: "Harness",
};

const EMPTY_FILES: readonly string[] = [];
const stagedAtts = new Map<string, C.AttachmentRecord[]>();
const loadAtts = (k: string): C.AttachmentRecord[] => [...(stagedAtts.get(k) ?? [])];
const saveAtts = (k: string, next: readonly C.AttachmentRecord[]) => {
    if (next.length) stagedAtts.set(k, [...next]);
    else stagedAtts.delete(k);
};

const fmtSize = (b: number): string =>
    !Number.isFinite(b) || b < 0
        ? ""
        : b < 1024
          ? `${Math.round(b)} B`
          : b < 1048576
            ? `${(b / 1024).toFixed(b >= 10240 ? 0 : 1)} KB`
            : `${(b / 1048576).toFixed(1)} MB`;
const skillBadge = (s: C.SlashCommandDescriptor): TriggerSourceBadge =>
    (s.scope && SCOPE_BADGE[s.scope]) ||
    ((s.skillPath ?? "").startsWith("~") || /\/(\.agents|\.claude)\//u.test(s.skillPath ?? "")
        ? "Personal"
        : "Repo");
const bareSkill = (raw: string): string =>
    raw.startsWith("/skill:") ? raw.slice(7) : /^[$/:]/u.test(raw) ? raw.slice(1) : raw;
const toBase64 = (file: File): Promise<string> =>
    new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => {
            const s = typeof r.result === "string" ? r.result : "";
            const i = s.indexOf(",");
            res(i >= 0 ? s.slice(i + 1) : s);
        };
        r.onerror = () => rej(new Error(`Failed to read file "${file.name}"`));
        r.readAsDataURL(file);
    });

export function ChatComposer(p: ChatComposerProps) {
    const {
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
    } = p;

    const listboxId = `composer-trigger-${useId()}`;
    const [draft, setDraft] = useState(() => loadThreadDraft(draftKey));
    const [caretPos, setCaretPos] = useState(() => loadThreadDraft(draftKey).length);
    const [modelOpen, setModelOpen] = useState(false);
    const [permOpen, setPermOpen] = useState(false);
    const [dismissedAt, setDismissedAt] = useState<number | undefined>();
    const [trigIdx, setTrigIdx] = useState(0);
    const [atts, setAtts] = useState<C.AttachmentRecord[]>(() => loadAtts(draftKey));
    const [uploading, setUploading] = useState(false);
    const [uploadErr, setUploadErr] = useState<string | undefined>();
    const [composing, setComposing] = useState(false);
    const [dragOver, setDragOver] = useState(false);
    const [narrow, setNarrow] = useState(() =>
        typeof window !== "undefined" ? window.innerWidth <= 520 : false,
    );

    const wrapRef = useRef<HTMLDivElement | null>(null);
    const taRef = useRef<HTMLTextAreaElement | null>(null);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const dragDepth = useRef(0);
    const uploadsByKey = useRef<Map<string, number>>(new Map());
    const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const prevKey = useRef(draftKey);
    const latestDraft = useRef({ key: draftKey, value: draft });
    if (prevKey.current === draftKey) latestDraft.current = { key: draftKey, value: draft };
    const histIdx = useRef<number | null>(null);
    const histSnap = useRef<string[]>([]);
    const unsentRef = useRef("");

    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onResize = () => setNarrow(window.innerWidth <= 520);
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, []);

    const flushDraft = useStableCallback((k: string, v: string) => {
        if (saveTimer.current) {
            clearTimeout(saveTimer.current);
            saveTimer.current = undefined;
        }
        saveThreadDraft(k, v);
    });

    useEffect(
        () => () => {
            if (saveTimer.current) {
                saveThreadDraft(latestDraft.current.key, latestDraft.current.value);
                clearTimeout(saveTimer.current);
            }
        },
        [],
    );

    useEffect(() => {
        if (prevKey.current !== draftKey) {
            if (saveTimer.current) {
                saveThreadDraft(prevKey.current, latestDraft.current.value);
                clearTimeout(saveTimer.current);
                saveTimer.current = undefined;
            }
            prevKey.current = draftKey;
            const loaded = loadThreadDraft(draftKey);
            latestDraft.current = { key: draftKey, value: loaded };
            setDraft(loaded);
            setCaretPos(loaded.length);
            setAtts(loadAtts(draftKey));
            setUploading((uploadsByKey.current.get(draftKey) ?? 0) > 0);
            setUploadErr(undefined);
            setDismissedAt(undefined);
            histIdx.current = null;
        }
    }, [draftKey]);

    useEffect(() => {
        if (!disabled) taRef.current?.focus();
    }, [draftKey, disabled]);

    useEffect(() => {
        if (prevKey.current !== draftKey) return undefined;
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
            saveThreadDraft(draftKey, draft);
            saveTimer.current = undefined;
        }, 180);
        return () => {
            if (saveTimer.current) {
                clearTimeout(saveTimer.current);
                saveTimer.current = undefined;
            }
        };
    }, [draftKey, draft]);

    useEffect(() => {
        const el = taRef.current;
        if (!el) return;
        if (!draft) {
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
        if (disabled) return undefined;
        const t = detectComposerTrigger(draft, caretPos);
        return t && dismissedAt !== t.start ? t : undefined;
    }, [draft, caretPos, disabled, dismissedAt]);

    useEffect(() => {
        if (activeTrigger && modelOpen) {
            setModelOpen(false);
            onModelPickerOpenChange?.(false);
        }
        if (activeTrigger && permOpen) setPermOpen(false);
    }, [activeTrigger, modelOpen, permOpen, onModelPickerOpenChange]);

    const atActive = activeTrigger?.kind === "@" && Boolean(onSearchWorkspaceFiles) && !composing;
    const { data: queriedFiles, loading: filesLoading } = useDebouncedQuery(
        atActive,
        [activeTrigger?.query],
        async () => (await onSearchWorkspaceFiles!(activeTrigger!.query)).slice(0, 16),
        120,
    );
    const fileHits = activeTrigger?.kind === "@" ? (queriedFiles ?? EMPTY_FILES) : EMPTY_FILES;

    const mergedSkills = useMemo(() => {
        const seen = new Set<string>();
        const out: C.SlashCommandDescriptor[] = [];
        for (const s of [...skills, ...(activeDriver?.skills ?? [])]) {
            const b = bareSkill(s.name).toLowerCase();
            if (b && !seen.has(b)) {
                seen.add(b);
                out.push(s);
            }
        }
        return out;
    }, [skills, activeDriver?.skills]);

    const builtIns = useMemo<TriggerSuggestion[]>(
        () =>
            disabled
                ? []
                : SLASH_SPECS.filter(
                      ([, , , fl]) =>
                          !(fl?.includes("t") && isLaunchpad) &&
                          !(fl?.includes("r") && !canRollback),
                  ).map(([name, description, action]) => ({
                      id: `cmd-${action}`,
                      kind: "/",
                      name: name!,
                      description: description!,
                      insertText: name!,
                      action: action as TriggerAction,
                      sourceBadge: "Harness",
                      sourceGroup: "built-in",
                  })),
        [disabled, isLaunchpad, canRollback],
    );

    const triggerItems = useMemo<TriggerSuggestion[]>(() => {
        if (!activeTrigger) return [];
        if (activeTrigger.kind === "/") {
            const seen = new Set<string>();
            const list: TriggerSuggestion[] = [];
            const add = (item: TriggerSuggestion) => {
                const k = item.name.toLowerCase();
                if (!seen.has(k)) {
                    seen.add(k);
                    list.push(item);
                }
            };
            if (activeTrigger.isAtPromptStart) {
                builtIns.forEach(add);
                for (const c of [...availableCommands, ...(activeDriver?.commands ?? [])]) {
                    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
                    add({
                        id: `provider-cmd-${name.toLowerCase()}`,
                        kind: "/",
                        name,
                        description: c.description,
                        insertText: `${name} `,
                        sourceBadge: "Provider",
                        sourceGroup: "provider",
                        argumentHint: c.argumentHint,
                    });
                }
            } else {
                const m = builtIns.find((b) => b.action === "model");
                if (m) add(m);
            }
            for (const s of mergedSkills) {
                const bare = bareSkill(s.name);
                add({
                    id: `slash-skill-${bare}`,
                    kind: "/",
                    name: `/skill:${bare}`,
                    description: s.description,
                    insertText: `/skill:${bare} `,
                    sourceBadge: skillBadge(s),
                    sourceGroup: "skill",
                    argumentHint: s.argumentHint,
                    searchAliases: [bare, `$${bare}`],
                });
            }
            return rankTriggerItems(list, activeTrigger.query);
        }
        if (activeTrigger.kind === "$") {
            const sig = activeTrigger.triggerChar === ":" ? ":" : "$";
            return rankTriggerItems(
                mergedSkills.map((s) => {
                    const bare = bareSkill(s.name);
                    return {
                        id: `skill-${bare}`,
                        kind: "$",
                        name: `${sig}${bare}`,
                        description: s.description,
                        insertText: `${sig}${bare} `,
                        sourceBadge: skillBadge(s),
                        sourceGroup: "skill",
                        argumentHint: s.argumentHint,
                        searchAliases: [bare],
                    };
                }),
                activeTrigger.query,
            );
        }
        return rankTriggerItems(
            fileHits.map((fp) => ({
                id: `file-${fp}`,
                kind: "@",
                name: `@${fp}`,
                description: "Attach workspace file reference",
                insertText: `@${fp} `,
                sourceGroup: "file",
            })),
            activeTrigger.query,
        );
    }, [
        activeTrigger,
        builtIns,
        availableCommands,
        activeDriver?.commands,
        mergedSkills,
        fileHits,
    ]);

    useEffect(() => {
        setTrigIdx(0);
    }, [activeTrigger?.kind, activeTrigger?.triggerChar, activeTrigger?.query]);
    const clampedIdx = triggerItems.length ? Math.min(trigIdx, triggerItems.length - 1) : 0;

    const runAction = useStableCallback((action: TriggerAction) => {
        if (action === "model") {
            if (activeTrigger) setDismissedAt(activeTrigger.start);
            setPermOpen(false);
            setModelOpen(true);
            onModelPickerOpenChange?.(true);
        } else if (action === "plan") onChangeApprovalProfile("plan");
        else if (action === "clear") (onClearThread ?? (() => onSlashAction?.("clear")))();
        else if (action === "fork") (onForkThread ?? (() => onSlashAction?.("fork")))();
        else if (action === "usage") (onOpenUsage ?? (() => onSlashAction?.("usage")))();
        else onSlashAction?.(action);
    });

    const selectTrigger = useStableCallback((item: TriggerSuggestion) => {
        if (!activeTrigger) return;
        const before = draft.slice(0, activeTrigger.start),
            after = draft.slice(activeTrigger.end);
        if (item.action) {
            const rem = `${before}${after}`.trim();
            setDraft(rem);
            setCaretPos(rem.length);
            setDismissedAt(undefined);
            runAction(item.action);
            return;
        }
        const ins =
            item.insertText.endsWith(" ") && after.startsWith(" ")
                ? item.insertText.slice(0, -1)
                : item.insertText;
        const nextCaret = before.length + item.insertText.length;
        setDraft(`${before}${ins}${after}`);
        setCaretPos(nextCaret);
        setDismissedAt(undefined);
        requestAnimationFrame(() => {
            taRef.current?.focus();
            taRef.current?.setSelectionRange(nextCaret, nextCaret);
        });
    });

    const uploadFiles = useStableCallback(async (fileList: FileList | File[]) => {
        if (!onUploadAttachment || disabled) return;
        const files = Array.from(fileList);
        if (!files.length) return;
        const key = draftKey;
        uploadsByKey.current.set(key, (uploadsByKey.current.get(key) ?? 0) + 1);
        if (prevKey.current === key) {
            setUploading(true);
            setUploadErr(undefined);
        }
        try {
            for (const f of files) {
                const uploaded = await onUploadAttachment({
                    name: f.name || "attachment",
                    mimeType: f.type || "application/octet-stream",
                    dataBase64: await toBase64(f),
                });
                const updated = [...loadAtts(key), uploaded];
                saveAtts(key, updated);
                if (prevKey.current === key) setAtts(updated);
            }
        } catch (err: unknown) {
            if (prevKey.current === key)
                setUploadErr(
                    err instanceof Error && err.message.trim()
                        ? err.message
                        : "Failed to upload attachment.",
                );
        } finally {
            const rem = (uploadsByKey.current.get(key) ?? 1) - 1;
            if (rem <= 0) uploadsByKey.current.delete(key);
            else uploadsByKey.current.set(key, rem);
            if (prevKey.current === key) setUploading(rem > 0);
        }
    });

    const submit = useStableCallback((mode: C.InteractMode) => {
        const trimmed = draft.trim();
        if ((!trimmed && !atts.length) || disabled) return;
        if (!atts.length) {
            const hit = builtIns.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
            if (hit?.action) {
                setDraft("");
                setCaretPos(0);
                histIdx.current = null;
                flushDraft(draftKey, "");
                runAction(hit.action);
                return;
            }
        }
        if (trimmed) pushPromptHistory(trimmed, historyScopeKey);
        const curAtts = atts.length ? [...atts] : undefined;
        setDraft("");
        setCaretPos(0);
        setAtts([]);
        saveAtts(draftKey, []);
        setUploadErr(undefined);
        histIdx.current = null;
        flushDraft(draftKey, "");
        onSend(trimmed, mode, curAtts);
    });

    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const primaryRunMode: C.InteractMode =
        gs.followUpBehavior === "steer" && canSteer ? "steer" : "followUp";
    const recallHistory = (nextText: string) => {
        setDraft(nextText);
        setCaretPos(nextText.length);
        requestAnimationFrame(() =>
            taRef.current?.setSelectionRange(nextText.length, nextText.length),
        );
    };

    const onKeyDown = useStableCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (activeTrigger && triggerItems.length > 0) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setTrigIdx(
                    (idx) =>
                        (idx + (e.key === "ArrowDown" ? 1 : -1) + triggerItems.length) %
                        triggerItems.length,
                );
                return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                if (!e.repeat && triggerItems[clampedIdx]) selectTrigger(triggerItems[clampedIdx]);
                return;
            }
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDismissedAt(activeTrigger.start);
                return;
            }
        }
        const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
        const { selectionStart: s = 0, selectionEnd: end = 0 } = e.currentTarget;
        if (e.key === "ArrowUp" && plain && s === end && !draft.slice(0, s).includes("\n")) {
            if (histIdx.current === null) {
                const h = loadPromptHistory(historyScopeKey);
                if (h.length) {
                    e.preventDefault();
                    histSnap.current = h;
                    unsentRef.current = draft;
                    histIdx.current = h.length - 1;
                    recallHistory(h[h.length - 1] ?? "");
                    return;
                }
            } else if (histIdx.current > 0) {
                e.preventDefault();
                histIdx.current -= 1;
                recallHistory(histSnap.current[histIdx.current] ?? "");
                return;
            }
        }
        if (
            e.key === "ArrowDown" &&
            histIdx.current !== null &&
            plain &&
            s === end &&
            !draft.slice(end).includes("\n")
        ) {
            e.preventDefault();
            histIdx.current += 1;
            if (histIdx.current >= histSnap.current.length) {
                histIdx.current = null;
                recallHistory(unsentRef.current);
            } else recallHistory(histSnap.current[histIdx.current] ?? "");
            return;
        }
        if (e.key !== "Enter") return;
        const mod = e.metaKey || e.ctrlKey;
        if (
            gs.sendShortcut === "mod-enter"
                ? !mod
                : gs.sendShortcut === "mod-enter-multiline"
                  ? draft.includes("\n")
                      ? !mod
                      : e.shiftKey
                  : e.shiftKey
        )
            return;
        e.preventDefault();
        if (e.repeat) return;
        const altMode: C.InteractMode =
            primaryRunMode === "steer" ? "followUp" : canSteer ? "steer" : "followUp";
        submit(
            e.altKey ? (isRunning ? altMode : "followUp") : isRunning ? primaryRunMode : "followUp",
        );
    });

    const canSubmit = Boolean((draft.trim() || atts.length) && !disabled);
    const sendKeyHint =
        gs.sendShortcut === "mod-enter" ||
        (gs.sendShortcut === "mod-enter-multiline" && draft.includes("\n"))
            ? "⌘/Ctrl+Enter"
            : "Enter";
    const altKeyHint = gs.sendShortcut === "mod-enter" ? "⌘/Ctrl+Alt+Enter" : "Alt+Enter";
    const isCustomPerms =
        approvalProfile !== gs.defaultApprovalProfile || executionMode !== gs.defaultExecutionMode;

    const handleDrag =
        (kind: "enter" | "over" | "leave" | "drop") => (e: DragEvent<HTMLDivElement>) => {
            if (!onUploadAttachment || disabled) return;
            if (
                kind !== "leave" &&
                kind !== "drop" &&
                !Array.from(e.dataTransfer.types).includes("Files")
            )
                return;
            e.preventDefault();
            if (kind === "enter") {
                dragDepth.current += 1;
                setDragOver(true);
            } else if (kind === "over") e.dataTransfer.dropEffect = "copy";
            else if (kind === "leave") {
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (dragDepth.current === 0) setDragOver(false);
            } else {
                dragDepth.current = 0;
                setDragOver(false);
                if (e.dataTransfer.files.length) void uploadFiles(e.dataTransfer.files);
            }
        };

    return (
        <div ref={wrapRef} className="composer-wrapper">
            <ComposerTriggerPopover
                id={listboxId}
                open={Boolean(activeTrigger)}
                kind={activeTrigger?.kind ?? "/"}
                triggerChar={activeTrigger?.triggerChar}
                query={activeTrigger?.query ?? ""}
                items={triggerItems}
                activeIndex={clampedIdx}
                loading={filesLoading}
                anchorRef={wrapRef}
                onHoverIndex={setTrigIdx}
                onSelect={selectTrigger}
                onDismiss={() => {
                    if (activeTrigger) setDismissedAt(activeTrigger.start);
                }}
            />
            <ComposerPermissionsPopover
                open={permOpen}
                approvalProfile={approvalProfile}
                executionMode={executionMode}
                supportsStrictMode={activeDriver?.capabilities.disableBuiltinTools === true}
                isRemoteWorkspace={isRemoteWorkspace}
                onClose={() => setPermOpen(false)}
                onChangeApprovalProfile={onChangeApprovalProfile}
                onChangeExecutionMode={onChangeExecutionMode}
            />
            <ModelPickerPopover
                open={modelOpen}
                drivers={drivers}
                favoriteModels={favoriteModels}
                selectedDriverId={selectedDriverId}
                selectedModel={selectedModel}
                reasoningEffort={reasoningEffort}
                onClose={() => {
                    setModelOpen(false);
                    onModelPickerOpenChange?.(false);
                }}
                onSelectModel={onSelectModel}
                onToggleFavorite={onToggleFavoriteModel}
                onChangeReasoningEffort={onChangeReasoningEffort}
                onOpenProvidersSettings={onOpenProvidersSettings}
                onRefreshModels={onRefreshModels}
            />

            <div
                className={`composer-card${dragOver ? " composer-card--drag-over" : ""}`}
                onDragEnter={handleDrag("enter")}
                onDragOver={handleDrag("over")}
                onDragLeave={handleDrag("leave")}
                onDrop={handleDrag("drop")}
            >
                {dragOver && (
                    <div className="composer-drop-overlay" data-testid="composer-drop-overlay">
                        <Ic.PaperclipIcon size={16} />
                        <span>Drop files to attach</span>
                    </div>
                )}
                {uploadErr && (
                    <div
                        className="composer-upload-error"
                        role="alert"
                        data-testid="composer-upload-error"
                    >
                        <span>{uploadErr}</span>
                        <button
                            type="button"
                            className="composer-upload-error-dismiss"
                            aria-label="Dismiss upload error"
                            onClick={() => setUploadErr(undefined)}
                        >
                            <Ic.XIcon size={12} />
                        </button>
                    </div>
                )}
                {atts.length > 0 && (
                    <div className="composer-attachments">
                        {atts.map((a) => {
                            const thumb = a.previewDataUrl ?? a.url;
                            const isImg = Boolean(
                                a.mimeType.toLowerCase().startsWith("image/") && thumb,
                            );
                            return (
                                <span
                                    key={a.id}
                                    className={`attachment-chip${isImg ? " attachment-chip--image" : ""}`}
                                >
                                    {isImg ? (
                                        <img
                                            src={thumb}
                                            alt={a.name}
                                            className="attachment-thumb"
                                        />
                                    ) : (
                                        <Ic.PaperclipIcon size={11} />
                                    )}
                                    <span className="attachment-meta">
                                        <span className="attachment-name mono" title={a.name}>
                                            {a.name}
                                        </span>
                                        {fmtSize(a.size) && (
                                            <span className="attachment-size tabular-nums">
                                                {fmtSize(a.size)}
                                            </span>
                                        )}
                                    </span>
                                    <button
                                        type="button"
                                        className="attachment-chip-remove"
                                        aria-label={`Remove ${a.name}`}
                                        onClick={() =>
                                            setAtts((prev) => {
                                                const n = prev.filter((x) => x.id !== a.id);
                                                saveAtts(prevKey.current, n);
                                                return n;
                                            })
                                        }
                                    >
                                        <Ic.XIcon size={11} />
                                    </button>
                                </span>
                            );
                        })}
                    </div>
                )}

                <textarea
                    ref={taRef}
                    className="composer-textarea"
                    aria-label="Message prompt"
                    aria-controls={activeTrigger ? listboxId : undefined}
                    aria-activedescendant={
                        activeTrigger && triggerItems.length
                            ? `${listboxId}-opt-${clampedIdx}`
                            : undefined
                    }
                    placeholder={
                        disabled
                            ? "This session has ended"
                            : narrow
                              ? "Ask anything... (/, $, @)"
                              : "Ask anything... Type / commands, $ skills, or @ files"
                    }
                    value={draft}
                    disabled={disabled}
                    onChange={(e) => {
                        histIdx.current = null;
                        setDraft(e.target.value);
                        setCaretPos(e.target.selectionStart ?? e.target.value.length);
                        setDismissedAt(undefined);
                    }}
                    onSelect={(e) =>
                        setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                    }
                    onKeyDown={onKeyDown}
                    onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
                        if (!onUploadAttachment || disabled) return;
                        const files = Array.from(e.clipboardData.items)
                            .filter((i) => i.kind === "file")
                            .map((i) => i.getAsFile())
                            .filter((f): f is File => f !== null);
                        if (files.length) {
                            e.preventDefault();
                            void uploadFiles(files);
                        }
                    }}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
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
                            <Ic.PlusIcon size={15} />
                        </button>
                        {onUploadAttachment && (
                            <>
                                <input
                                    ref={fileRef}
                                    type="file"
                                    multiple
                                    style={{ display: "none" }}
                                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                                        if (e.target.files?.length) {
                                            void uploadFiles(e.target.files);
                                            e.target.value = "";
                                        }
                                    }}
                                />
                                <button
                                    type="button"
                                    className="composer-icon-btn"
                                    aria-label="Attach file"
                                    title={uploading ? "Uploading..." : "Attach file"}
                                    disabled={disabled || uploading}
                                    onClick={() => fileRef.current?.click()}
                                >
                                    <Ic.PaperclipIcon size={14} />
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            className={`composer-model-pill${modelOpen ? " composer-model-pill--open" : ""}`}
                            data-model-picker-trigger="true"
                            aria-label="Select model and thinking level"
                            aria-expanded={modelOpen}
                            disabled={disabled}
                            onClick={() =>
                                setModelOpen((prev) => {
                                    const next = !prev;
                                    if (next) {
                                        setPermOpen(false);
                                        if (activeTrigger) setDismissedAt(activeTrigger.start);
                                    }
                                    onModelPickerOpenChange?.(next);
                                    return next;
                                })
                            }
                        >
                            {activeDriver && (
                                <Ic.ProviderGlyph
                                    driver={activeDriver.config.driver}
                                    hint={`${activeDriver.config.name} ${activeDriver.config.command ?? ""}`}
                                    accountTag={activeDriver.config.accountTag}
                                    size={14}
                                />
                            )}
                            <span className="composer-model-label">
                                {Fmt.resolveFriendlyModelLabel(activeDriver, selectedModel)}
                            </span>
                            {reasoningEffort && reasoningEffort !== "none" && (
                                <span className="composer-effort-tag">
                                    {Fmt.formatReasoningEffortLabel(reasoningEffort)}
                                </span>
                            )}
                            <Ic.ChevronDownIcon
                                size={12}
                                className={`chevron-rot chevron-rot--down${modelOpen ? " chevron-rot--flip" : ""}`}
                            />
                        </button>
                    </div>
                    <div className="composer-inner-right">
                        {isRunning && draft.trim() && (
                            <span className="composer-steer-hint">
                                {primaryRunMode === "steer"
                                    ? `${sendKeyHint} to steer · ${altKeyHint} to queue`
                                    : canSteer
                                      ? `${sendKeyHint} to queue · ${altKeyHint} to steer`
                                      : `${sendKeyHint} to queue`}
                            </span>
                        )}
                        {isRunning && (
                            <button
                                type="button"
                                className="composer-circle-btn composer-circle-btn--stop"
                                aria-label="Stop active run"
                                title="Stop active run"
                                onClick={onAbort}
                            >
                                <Ic.StopIcon size={12} />
                            </button>
                        )}
                        <button
                            type="button"
                            className="composer-circle-btn composer-circle-btn--send"
                            aria-label={
                                isRunning && primaryRunMode === "steer"
                                    ? "Steer run"
                                    : "Send message"
                            }
                            title={
                                isRunning && primaryRunMode === "steer"
                                    ? `Steer active run (${sendKeyHint})`
                                    : isRunning
                                      ? `Queue follow-up (${sendKeyHint})`
                                      : `Send message (${sendKeyHint})`
                            }
                            disabled={!canSubmit}
                            onClick={() => submit(isRunning ? primaryRunMode : "followUp")}
                        >
                            <Ic.ArrowUpIcon size={15} />
                        </button>
                    </div>
                </div>
            </div>

            <div className="composer-below-row">
                <div className="composer-below-left">
                    {branchSlot ?? (
                        <div className="composer-env-meta" dir="ltr">
                            {worktreeBranch ? (
                                <Ic.GitBranchIcon size={12} />
                            ) : (
                                <Ic.FolderIcon size={12} />
                            )}
                            <span>{instanceName}</span>
                            <span className="meta-dot">·</span>
                            <span>{worktreeBranch ?? "Local copy"}</span>
                        </div>
                    )}
                </div>
                <button
                    type="button"
                    className={`composer-perm-summary${isCustomPerms ? " composer-perm-summary--custom" : ""}${permOpen ? " composer-perm-summary--open" : ""}`}
                    data-perm-popover-trigger="true"
                    data-testid="composer-perm-summary"
                    aria-label="Permission and sandbox settings"
                    aria-expanded={permOpen}
                    title={
                        isCustomPerms
                            ? "Custom permissions & DevShell mode (differs from global defaults)"
                            : "Change approval profile & DevShell tools mode"
                    }
                    disabled={disabled}
                    onClick={() =>
                        setPermOpen((prev) => {
                            const next = !prev;
                            if (next) {
                                if (modelOpen) {
                                    setModelOpen(false);
                                    onModelPickerOpenChange?.(false);
                                }
                                if (activeTrigger) setDismissedAt(activeTrigger.start);
                            }
                            return next;
                        })
                    }
                >
                    <Ic.ShieldIcon size={12} />
                    <span>{Fmt.formatApprovalProfileLabel(approvalProfile)}</span>
                    <span className="meta-dot">·</span>
                    <Ic.LockIcon size={11} />
                    <span>
                        {executionMode === "devshell-disabled"
                            ? "DevShell Off"
                            : Fmt.formatExecutionModeLabel(executionMode, "long")}
                    </span>
                </button>
            </div>
        </div>
    );
}
