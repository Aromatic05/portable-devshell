import type { UploadAttachmentInput } from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    lazy,
    Suspense,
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
import { useI18n } from "../../lib/i18n.js";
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

const LazyModelPickerPopover = lazy(() =>
    import("./ModelPickerPopover.js").then((m) => ({ default: m.ModelPickerPopover })),
);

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
    leftActionLabel?: string;
    availableCommands?: readonly C.SlashCommandDescriptor[];
    skills?: readonly C.SlashCommandDescriptor[];
    queuedTurns?: readonly C.TurnRecord[];
    suggestedPrompt?: string;
    externalDraft?: { text: string; mode?: "replace" | "append"; nonce: number };
    externalFiles?: { files: File[]; nonce: number };
    branchSlot?: ReactNode;
    historyScopeKey?: string;
    onModelPickerOpenChange?: (open: boolean) => void;
    onLeftAction?: () => void;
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
    onSlashAction?: (action: NonNullable<TriggerSuggestion["action"]>, arg?: string) => void;
    onCancelQueuedTurn?: (turnId: string) => void;
    onSteerQueuedTurn?: (turnId: string, message: string) => void;
    onSearchWorkspaceFiles?: (query: string) => Promise<string[]>;
    onUploadAttachment?: (input: UploadAttachmentInput) => Promise<C.AttachmentRecord>;
    onSend: (
        message: string,
        mode: C.InteractMode,
        attachments?: readonly C.AttachmentRecord[],
    ) => void;
    onAbort: () => void;
}

const STASH_KEY = "devshell.harness.promptStash";
const LARGE_PASTE_BYTES = 32_768;
const QUEUE_ONLY_SLASH_RE =
    /^\/(?:compact|handoff|clear|fork|settle|snooze|title|rollback)(?:\s|$)/iu;

const SLASH_SPECS = parseTable(`
/model|Switch model, provider, and thinking level|model|
/plan|Switch to Plan approval mode for read-only planning|plan|
/clear|Start a fresh session in this project|clear|t
/fork|Fork this conversation into a new branch thread|fork|t
/compact|Compact conversation history to free context window|compact|t
/handoff|Hand off context to a fresh session or another model|handoff|t
/side|Ask a quick question in a side chat|side|ta|<question>
/btw|Ask an aside question in a side chat|btw|ta|<question>
/settle|Mark this thread settled or reopen it|settle|t
/snooze|Snooze this thread for N minutes (default 60)|snooze|ta|<mins>
/title|Regenerate thread title automatically|title|t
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

interface StagedAttachment {
    localId: string;
    record?: C.AttachmentRecord;
    name: string;
    mimeType: string;
    size: number;
    objectUrl?: string;
    pending?: boolean;
}

const MOBILE_APPROVAL_OPTS: readonly [C.ApprovalProfile, string, ReactNode][] = [
    ["plan", "Plan", <Ic.FileIcon key="p" size={13} />],
    ["supervised", "Supervised", <Ic.ShieldIcon key="s" size={13} />],
    ["workspace-auto", "Workspace", <Ic.FolderIcon key="w" size={13} />],
    ["full-auto", "Full Auto", <Ic.SparklesIcon key="f" size={13} />],
];
const MOBILE_EXEC_OPTS: readonly [C.ExecutionMode, string, ReactNode][] = [
    ["devshell-strict", "Full DevShell", <Ic.LockIcon key="s" size={13} />],
    ["local-hybrid", "Hybrid", <Ic.TerminalIcon key="h" size={13} />],
    ["devshell-disabled", "Off", <Ic.XIcon key="o" size={13} />],
];

const EMPTY_FILES: readonly string[] = [];
const COMPRESS_MIN_BYTES = 1_500_000;
const COMPRESS_MAX_EDGE = 2560;
const COMPRESSIBLE_IMAGE_RE = /^image\/(?:png|jpe?g|webp)$/iu;
let attLocalSeq = 1;
const stagedAtts = new Map<string, StagedAttachment[]>();
const loadAtts = (k: string): StagedAttachment[] => [...(stagedAtts.get(k) ?? [])];
const saveAtts = (k: string, next: readonly StagedAttachment[]) => {
    if (next.length) stagedAtts.set(k, [...next]);
    else stagedAtts.delete(k);
};
const createPreviewObjectUrl = (file: File): string | undefined => {
    if (!file.type.toLowerCase().startsWith("image/")) return undefined;
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return undefined;
    try {
        return URL.createObjectURL(file);
    } catch {
        return undefined;
    }
};
const revokePreviewObjectUrl = (url?: string) => {
    if (!url || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
    try {
        URL.revokeObjectURL(url);
    } catch {
        /* ignore */
    }
};

async function maybeCompressImage(file: File): Promise<File> {
    if (
        !COMPRESSIBLE_IMAGE_RE.test(file.type) ||
        file.size <= COMPRESS_MIN_BYTES ||
        typeof createImageBitmap !== "function"
    ) {
        return file;
    }
    try {
        const bitmap = await createImageBitmap(file);
        try {
            const maxDim = Math.max(bitmap.width, bitmap.height);
            const scale = maxDim > COMPRESS_MAX_EDGE ? COMPRESS_MAX_EDGE / maxDim : 1;
            const w = Math.max(1, Math.round(bitmap.width * scale));
            const h = Math.max(1, Math.round(bitmap.height * scale));
            let blob: Blob | null = null;
            if (typeof OffscreenCanvas !== "undefined") {
                const canvas = new OffscreenCanvas(w, h);
                const ctx = canvas.getContext("2d");
                if (!ctx) return file;
                ctx.drawImage(bitmap, 0, 0, w, h);
                blob =
                    (await canvas
                        .convertToBlob({ type: "image/webp", quality: 0.85 })
                        .catch(() => null)) ??
                    (await canvas
                        .convertToBlob({ type: "image/jpeg", quality: 0.85 })
                        .catch(() => null));
            } else if (typeof document !== "undefined") {
                const canvas = document.createElement("canvas");
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext?.("2d");
                if (!ctx) return file;
                ctx.drawImage(bitmap, 0, 0, w, h);
                const encode = (type: string) =>
                    new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), type, 0.85));
                blob = (await encode("image/webp")) ?? (await encode("image/jpeg"));
            }
            if (!blob || blob.size >= file.size) return file;
            const ext = blob.type === "image/webp" ? ".webp" : ".jpg";
            const nextName = (file.name || "image").replace(/\.[^.]+$/u, "") + ext;
            return new File([blob], nextName, { type: blob.type });
        } finally {
            bitmap.close?.();
        }
    } catch {
        return file;
    }
}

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

export function ChatComposer(p: ChatComposerProps) {
    const { t } = useI18n();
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
        queuedTurns = [],
        suggestedPrompt,
        externalDraft,
        externalFiles,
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
        onCancelQueuedTurn,
        onSteerQueuedTurn,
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
    const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
    const [dismissedAt, setDismissedAt] = useState<number | undefined>();
    const [trigIdx, setTrigIdx] = useState(0);
    const [atts, setAtts] = useState<StagedAttachment[]>(() => loadAtts(draftKey));
    const [uploading, setUploading] = useState(false);
    const [uploadErr, setUploadErr] = useState<string | undefined>();
    const [composing, setComposing] = useState(false);
    const [dragOver, setDragOver] = useState(false);
    const [hasStash, setHasStash] = useState(() => {
        try {
            return Boolean(globalThis.localStorage?.getItem(STASH_KEY));
        } catch {
            return false;
        }
    });
    const [narrow, setNarrow] = useState(() =>
        typeof window !== "undefined" ? window.innerWidth <= 640 : false,
    );

    const wrapRef = useRef<HTMLDivElement | null>(null);
    const taRef = useRef<HTMLTextAreaElement | null>(null);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const [dismissedSug, setDismissedSug] = useState<string | undefined>();
    const activeSuggestion =
        !draft && !disabled && suggestedPrompt && suggestedPrompt !== dismissedSug
            ? suggestedPrompt
            : undefined;
    const shiftHeldRef = useRef(false);
    const extRef = useRef({ draft: 0, files: 0 });
    const dragDepth = useRef(0);
    const uploadsByKey = useRef<Map<string, number>>(new Map());
    const ownedObjectUrlsRef = useRef<Set<string>>(new Set());
    const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const prevKey = useRef(draftKey);
    const latestDraft = useRef({ key: draftKey, value: draft });
    if (prevKey.current === draftKey) latestDraft.current = { key: draftKey, value: draft };
    const histIdx = useRef<number | null>(null);
    const histSnap = useRef<string[]>([]);
    const unsentRef = useRef("");

    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onResize = () => setNarrow(window.innerWidth <= 640);
        const onKey = (down: boolean) => (e: globalThis.KeyboardEvent) => {
            if (e.key === "Shift") shiftHeldRef.current = down;
        };
        const onDown = onKey(true),
            onUp = onKey(false),
            onBlur = () => {
                shiftHeldRef.current = false;
            };
        window.addEventListener("resize", onResize);
        window.addEventListener("keydown", onDown);
        window.addEventListener("keyup", onUp);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("resize", onResize);
            window.removeEventListener("keydown", onDown);
            window.removeEventListener("keyup", onUp);
            window.removeEventListener("blur", onBlur);
        };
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
            const revoked = ownedObjectUrlsRef.current;
            for (const url of revoked) revokePreviewObjectUrl(url);
            for (const [k, list] of stagedAtts.entries()) {
                const cleaned = list
                    .filter((x) => !x.pending)
                    .map((x) =>
                        x.objectUrl && revoked.has(x.objectUrl)
                            ? { ...x, objectUrl: undefined }
                            : x,
                    );
                saveAtts(k, cleaned);
            }
            revoked.clear();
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
            setMobileSheetOpen(false);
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
        const minH = narrow ? 28 : 48;
        const maxH = narrow ? 120 : 200;
        el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`;
    }, [draft, narrow]);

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
        if (activeTrigger && mobileSheetOpen) setMobileSheetOpen(false);
    }, [activeTrigger, modelOpen, permOpen, mobileSheetOpen, onModelPickerOpenChange]);
    useEffect(() => {
        if (!mobileSheetOpen) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (!e.isComposing && e.keyCode !== 229 && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setMobileSheetOpen(false);
            }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [mobileSheetOpen]);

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
                  ).map(([name, description, action, fl, argHint]) => ({
                      id: `cmd-${action}`,
                      kind: "/",
                      name: name!,
                      description: t(description!),
                      insertText: fl?.includes("a") ? `${name!} ` : name!,
                      action: fl?.includes("a") ? undefined : (action as TriggerAction),
                      argumentHint: argHint || undefined,
                      sourceBadge: "Harness",
                      sourceGroup: "built-in",
                  })),
        [disabled, isLaunchpad, canRollback, t],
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
                description: t("Attach workspace file reference"),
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
        t,
    ]);

    useEffect(() => {
        setTrigIdx(0);
    }, [activeTrigger?.kind, activeTrigger?.triggerChar, activeTrigger?.query]);
    const clampedIdx = triggerItems.length ? Math.min(trigIdx, triggerItems.length - 1) : 0;

    const runAction = useStableCallback((action: TriggerAction, arg?: string) => {
        if (action === "model") {
            if (activeTrigger) setDismissedAt(activeTrigger.start);
            setPermOpen(false);
            setModelOpen(true);
            onModelPickerOpenChange?.(true);
        } else if (action === "plan") onChangeApprovalProfile("plan");
        else if (action === "clear") (onClearThread ?? (() => onSlashAction?.("clear")))();
        else if (action === "fork") (onForkThread ?? (() => onSlashAction?.("fork")))();
        else if (action === "usage") (onOpenUsage ?? (() => onSlashAction?.("usage")))();
        else onSlashAction?.(action, arg);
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
        const pendingPairs = files.map((file) => {
            const objectUrl = createPreviewObjectUrl(file);
            if (objectUrl) ownedObjectUrlsRef.current.add(objectUrl);
            const item: StagedAttachment = {
                localId: `att-local-${++attLocalSeq}`,
                name: file.name || "attachment",
                mimeType: file.type || "application/octet-stream",
                size: file.size,
                objectUrl,
                pending: true,
            };
            return { file, item };
        });

        const optimistic = [...loadAtts(key), ...pendingPairs.map((x) => x.item)];
        saveAtts(key, optimistic);
        uploadsByKey.current.set(key, (uploadsByKey.current.get(key) ?? 0) + pendingPairs.length);
        if (prevKey.current === key) {
            setAtts(optimistic);
            setUploading(true);
            setUploadErr(undefined);
        }

        const results = await Promise.allSettled(
            pendingPairs.map(async ({ file, item }) => {
                try {
                    const prepared = await maybeCompressImage(file);
                    const uploaded = await onUploadAttachment({
                        file: prepared,
                        name: prepared.name || item.name,
                        mimeType: prepared.type || item.mimeType || "application/octet-stream",
                    });
                    const cur = loadAtts(key);
                    const exists = cur.some((x) => x.localId === item.localId);
                    if (exists) {
                        const next = cur.map((x) =>
                            x.localId === item.localId
                                ? {
                                      ...x,
                                      record: uploaded,
                                      name: uploaded.name,
                                      mimeType: uploaded.mimeType,
                                      size: uploaded.size,
                                      pending: false,
                                  }
                                : x,
                        );
                        saveAtts(key, next);
                        if (prevKey.current === key) setAtts(next);
                    }
                } catch (err) {
                    const cur = loadAtts(key);
                    const removed = cur.find((x) => x.localId === item.localId);
                    if (removed?.objectUrl) {
                        revokePreviewObjectUrl(removed.objectUrl);
                        ownedObjectUrlsRef.current.delete(removed.objectUrl);
                    }
                    const next = cur.filter((x) => x.localId !== item.localId);
                    saveAtts(key, next);
                    if (prevKey.current === key) setAtts(next);
                    throw err;
                } finally {
                    const rem = (uploadsByKey.current.get(key) ?? 1) - 1;
                    if (rem <= 0) uploadsByKey.current.delete(key);
                    else uploadsByKey.current.set(key, rem);
                    if (prevKey.current === key) setUploading(rem > 0);
                }
            }),
        );

        const firstFailure = results.find(
            (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstFailure && prevKey.current === key) {
            const err: unknown = firstFailure.reason;
            setUploadErr(
                err instanceof Error && err.message.trim()
                    ? err.message
                    : t("Failed to upload attachment."),
            );
        }
    });

    const setDraftAt = (next: string, pos = next.length, flush = false) => {
        setDraft(next);
        setCaretPos(pos);
        if (flush) flushDraft(draftKey, next);
        requestAnimationFrame(() => taRef.current?.setSelectionRange(pos, pos));
    };

    useEffect(() => {
        if (!externalDraft || externalDraft.nonce === extRef.current.draft) return;
        extRef.current.draft = externalDraft.nonce;
        setDraft((prev) => {
            const next =
                externalDraft.mode === "append" && prev.trim()
                    ? `${prev.trimEnd()}\n\n${externalDraft.text}`
                    : externalDraft.text;
            setCaretPos(next.length);
            flushDraft(draftKey, next);
            return next;
        });
        requestAnimationFrame(() => taRef.current?.focus());
    }, [externalDraft, draftKey, flushDraft]);

    useEffect(() => {
        if (!externalFiles || externalFiles.nonce === extRef.current.files) return;
        extRef.current.files = externalFiles.nonce;
        if (externalFiles.files.length) void uploadFiles(externalFiles.files);
    }, [externalFiles, uploadFiles]);

    const toggleStash = useStableCallback(() => {
        try {
            const stored = globalThis.localStorage?.getItem(STASH_KEY) ?? "";
            if (draft.trim()) {
                globalThis.localStorage?.setItem(STASH_KEY, draft);
                setHasStash(true);
                setDraftAt(stored, stored.length, true);
            } else if (stored) {
                globalThis.localStorage?.removeItem(STASH_KEY);
                setHasStash(false);
                setDraftAt(stored, stored.length, true);
            }
            taRef.current?.focus();
        } catch {
            /* ignore */
        }
    });

    const hasPendingUploads = uploading || atts.some((a) => a.pending);
    const submit = useStableCallback((mode: C.InteractMode) => {
        const trimmed = draft.trim();
        const readyAtts = atts
            .map((a) => a.record)
            .filter((r): r is C.AttachmentRecord => Boolean(r));
        if ((!trimmed && !readyAtts.length) || disabled || hasPendingUploads) return;
        if (!readyAtts.length) {
            const mArg = !isLaunchpad
                ? /^\/(side|btw|snooze|handoff)(?:\s+([\s\S]+))?$/iu.exec(trimmed)
                : null;
            const act = mArg?.[1]?.toLowerCase() as TriggerAction | undefined;
            const arg = mArg?.[2]?.trim();
            const hitAct =
                act && (act === "snooze" || act === "handoff" || arg)
                    ? act
                    : builtIns.find((c) => c.name.toLowerCase() === trimmed.toLowerCase())?.action;
            if (hitAct) {
                setDraft("");
                setCaretPos(0);
                histIdx.current = null;
                flushDraft(draftKey, "");
                runAction(hitAct, act ? arg : undefined);
                return;
            }
        }
        const effectiveMode: C.InteractMode =
            isRunning && QUEUE_ONLY_SLASH_RE.test(trimmed) ? "followUp" : mode;
        if (trimmed) pushPromptHistory(trimmed, historyScopeKey);
        const curAtts = readyAtts.length ? readyAtts : undefined;
        for (const a of atts) {
            if (a.objectUrl) {
                revokePreviewObjectUrl(a.objectUrl);
                ownedObjectUrlsRef.current.delete(a.objectUrl);
            }
        }
        setDraft("");
        setCaretPos(0);
        setAtts([]);
        saveAtts(draftKey, []);
        setUploadErr(undefined);
        histIdx.current = null;
        flushDraft(draftKey, "");
        onSend(trimmed, effectiveMode, curAtts);
    });

    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const primaryRunMode: C.InteractMode =
        gs.followUpBehavior === "steer" && canSteer ? "steer" : "followUp";
    const recallHistory = (nextText: string) => setDraftAt(nextText);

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
        if (activeSuggestion && !draft && (e.key === "Tab" || (e.key === "ArrowRight" && plain))) {
            e.preventDefault();
            return recallHistory(activeSuggestion);
        }
        if (activeSuggestion && e.key === "Escape") {
            e.preventDefault();
            return setDismissedSug(activeSuggestion);
        }
        if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && draft) {
            const ls = draft.lastIndexOf("\n", Math.max(0, s - 1)) + 1;
            if (
                /^\s*(?:[-*]\s|\d+\.\s|>\s|```)/u.test(draft.slice(ls, end)) ||
                draft.slice(0, s).split("```").length % 2 === 0
            ) {
                e.preventDefault();
                const rm = e.shiftKey
                    ? draft.slice(ls).startsWith("  ")
                        ? 2
                        : draft.slice(ls).startsWith("\t")
                          ? 1
                          : 0
                    : 0;
                if (e.shiftKey && rm)
                    setDraftAt(draft.slice(0, ls) + draft.slice(ls + rm), Math.max(ls, s - rm));
                else if (!e.shiftKey)
                    setDraftAt(`${draft.slice(0, ls)}  ${draft.slice(ls)}`, s + 2);
                return;
            }
        }
        if (
            e.key === "ArrowUp" &&
            e.altKey &&
            !e.shiftKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            s === 0 &&
            end === 0 &&
            queuedTurns.length > 0 &&
            onCancelQueuedTurn
        ) {
            e.preventDefault();
            const latest = queuedTurns[queuedTurns.length - 1]!;
            onCancelQueuedTurn(latest.id);
            return recallHistory(latest.inputText);
        }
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
        if (mod && !draft.trim() && !atts.length && queuedTurns.length > 0 && onSteerQueuedTurn) {
            e.preventDefault();
            if (!e.repeat) onSteerQueuedTurn(queuedTurns[0]!.id, queuedTurns[0]!.inputText);
            return;
        }
        const willInsertNewline =
            gs.sendShortcut === "mod-enter"
                ? !mod
                : gs.sendShortcut === "mod-enter-multiline"
                  ? draft.includes("\n")
                      ? !mod
                      : e.shiftKey
                  : e.shiftKey;
        if (willInsertNewline) {
            if (s === end) {
                const ls = draft.lastIndexOf("\n", Math.max(0, s - 1)) + 1,
                    line = draft.slice(ls, s);
                const lm = /^(\s*)([-*]\s(?:\[[ xX]\]\s)?|(\d+)\.\s|>\s)(.*)$/u.exec(line);
                if (lm) {
                    e.preventDefault();
                    const [, indent, marker, numStr, body] = lm;
                    if (!body!.trim()) setDraftAt(draft.slice(0, ls) + draft.slice(s), ls);
                    else {
                        const ins = `\n${indent}${numStr ? `${Number(numStr) + 1}. ` : marker!.replace(/\[[xX]\]/u, "[ ]")}`;
                        setDraftAt(draft.slice(0, s) + ins + draft.slice(s), s + ins.length);
                    }
                    return;
                }
                if (/^\s*```[A-Za-z0-9_-]*$/u.test(line) && !draft.slice(s).includes("```")) {
                    e.preventDefault();
                    setDraftAt(`${draft.slice(0, s)}\n\n\`\`\`${draft.slice(s)}`, s + 1);
                }
            }
            return;
        }
        e.preventDefault();
        if (e.repeat) return;
        const altMode: C.InteractMode =
            primaryRunMode === "steer" ? "followUp" : canSteer ? "steer" : "followUp";
        submit(
            e.altKey ? (isRunning ? altMode : "followUp") : isRunning ? primaryRunMode : "followUp",
        );
    });

    const canSubmit = Boolean(
        (draft.trim() || atts.some((a) => Boolean(a.record))) && !disabled && !hasPendingUploads,
    );
    const sendKeyHint =
        gs.sendShortcut === "mod-enter" ||
        (gs.sendShortcut === "mod-enter-multiline" && draft.includes("\n"))
            ? "⌘/Ctrl+Enter"
            : "Enter";
    const altKeyHint = gs.sendShortcut === "mod-enter" ? "⌘/Ctrl+Alt+Enter" : "Alt+Enter";
    const isCustomPerms =
        approvalProfile !== gs.defaultApprovalProfile || executionMode !== gs.defaultExecutionMode;
    const supportsStrictMode = activeDriver?.capabilities.disableBuiltinTools === true;
    const hasMobileIndicator =
        atts.length > 0 ||
        isCustomPerms ||
        hasStash ||
        Boolean(reasoningEffort && reasoningEffort !== "none");
    const stashLabel = draft.trim()
        ? hasStash
            ? t("Swap with stashed draft")
            : t("Stash draft")
        : t("Restore stashed draft");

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
            {modelOpen && (
                <Suspense fallback={null}>
                    <LazyModelPickerPopover
                        open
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
                </Suspense>
            )}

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
                        <span>{t("Drop files to attach")}</span>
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
                            aria-label={t("Dismiss upload error")}
                            onClick={() => setUploadErr(undefined)}
                        >
                            <Ic.XIcon size={12} />
                        </button>
                    </div>
                )}
                {atts.length > 0 && (
                    <div className="composer-attachments">
                        {atts.map((a) => {
                            const thumb = a.objectUrl ?? a.record?.previewDataUrl ?? a.record?.url;
                            const isImg = Boolean(
                                a.mimeType.toLowerCase().startsWith("image/") && thumb,
                            );
                            return (
                                <span
                                    key={a.localId}
                                    data-testid={
                                        a.pending
                                            ? "attachment-chip-pending"
                                            : "attachment-chip-ready"
                                    }
                                    className={`attachment-chip${isImg ? " attachment-chip--image" : ""}${a.pending ? " attachment-chip--pending" : ""}`}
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
                                        {a.pending ? (
                                            <span className="attachment-size">
                                                {t("Uploading...")}
                                            </span>
                                        ) : (
                                            fmtSize(a.size) && (
                                                <span className="attachment-size tabular-nums">
                                                    {fmtSize(a.size)}
                                                </span>
                                            )
                                        )}
                                    </span>
                                    <button
                                        type="button"
                                        className="attachment-chip-remove"
                                        aria-label={`Remove ${a.name}`}
                                        onClick={() =>
                                            setAtts((prev) => {
                                                const target = prev.find(
                                                    (x) => x.localId === a.localId,
                                                );
                                                if (target?.objectUrl) {
                                                    revokePreviewObjectUrl(target.objectUrl);
                                                    ownedObjectUrlsRef.current.delete(
                                                        target.objectUrl,
                                                    );
                                                }
                                                const n = prev.filter(
                                                    (x) => x.localId !== a.localId,
                                                );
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

                <div className="composer-main-row">
                    <button
                        type="button"
                        className={`composer-mobile-plus-btn${mobileSheetOpen ? " composer-mobile-plus-btn--open" : ""}`}
                        data-testid="composer-mobile-options-btn"
                        aria-label={t("Composer options")}
                        aria-expanded={mobileSheetOpen}
                        disabled={disabled}
                        onClick={() =>
                            setMobileSheetOpen((prev) => {
                                const next = !prev;
                                if (next) {
                                    if (modelOpen) {
                                        setModelOpen(false);
                                        onModelPickerOpenChange?.(false);
                                    }
                                    setPermOpen(false);
                                    if (activeTrigger) setDismissedAt(activeTrigger.start);
                                }
                                return next;
                            })
                        }
                    >
                        <Ic.PlusIcon size={17} />
                        {hasMobileIndicator && (
                            <span className="composer-mobile-plus-dot" aria-hidden="true" />
                        )}
                    </button>
                    <textarea
                        ref={taRef}
                        className="composer-textarea"
                        aria-label={t("Message prompt")}
                        aria-controls={activeTrigger ? listboxId : undefined}
                        aria-activedescendant={
                            activeTrigger && triggerItems.length
                                ? `${listboxId}-opt-${clampedIdx}`
                                : undefined
                        }
                        placeholder={
                            disabled
                                ? t("This session has ended")
                                : activeSuggestion
                                  ? t("{suggestion}  (Tab to accept)", {
                                        suggestion: activeSuggestion,
                                    })
                                  : narrow
                                    ? t("Ask anything... (/, $, @)")
                                    : t("Ask anything... Type / commands, $ skills, or @ files")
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
                            setCaretPos(
                                e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                            )
                        }
                        onKeyDown={onKeyDown}
                        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
                            if (!onUploadAttachment || disabled) return;
                            const files = Array.from(e.clipboardData.items ?? [])
                                .filter((i) => i.kind === "file")
                                .map((i) => i.getAsFile())
                                .filter((f): f is File => f !== null);
                            if (files.length) {
                                e.preventDefault();
                                void uploadFiles(files);
                                return;
                            }
                            if (!shiftHeldRef.current) {
                                const text = e.clipboardData.getData?.("text/plain") ?? "";
                                if (text && new Blob([text]).size >= LARGE_PASTE_BYTES) {
                                    e.preventDefault();
                                    void uploadFiles([
                                        new File([text], "pasted-text.txt", { type: "text/plain" }),
                                    ]);
                                }
                            }
                        }}
                        onCompositionStart={() => setComposing(true)}
                        onCompositionEnd={() => setComposing(false)}
                        rows={1}
                    />

                    <div className="composer-inner-bar">
                        <div className="composer-inner-left">
                            {leftActionLabel && onLeftAction && (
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
                            )}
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
                                        aria-label={t("Attach file")}
                                        title={uploading ? t("Uploading...") : t("Attach file")}
                                        disabled={disabled}
                                        onClick={() => fileRef.current?.click()}
                                    >
                                        <Ic.PaperclipIcon size={14} />
                                    </button>
                                </>
                            )}
                            {(draft.trim() || hasStash) && (
                                <button
                                    type="button"
                                    className={`composer-icon-btn${hasStash ? " composer-icon-btn--accent" : ""}`}
                                    data-testid="composer-stash-btn"
                                    aria-label={stashLabel}
                                    title={stashLabel}
                                    disabled={disabled}
                                    onClick={toggleStash}
                                >
                                    <Ic.ArchiveIcon size={13} />
                                </button>
                            )}
                            <button
                                type="button"
                                className={`composer-model-pill${modelOpen ? " composer-model-pill--open" : ""}`}
                                data-model-picker-trigger="true"
                                aria-label={t("Select model and thinking level")}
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
                                        ? t("{send} to steer · {alt} to queue", {
                                              send: sendKeyHint,
                                              alt: altKeyHint,
                                          })
                                        : canSteer
                                          ? t("{send} to queue · {alt} to steer", {
                                                send: sendKeyHint,
                                                alt: altKeyHint,
                                            })
                                          : t("{send} to queue", { send: sendKeyHint })}
                                </span>
                            )}
                            {isRunning && (
                                <button
                                    type="button"
                                    className="composer-circle-btn composer-circle-btn--stop"
                                    aria-label={t("Stop active run")}
                                    title={t("Stop active run")}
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
                                        ? t("Steer run")
                                        : t("Send message")
                                }
                                title={
                                    isRunning && primaryRunMode === "steer"
                                        ? t("Steer active run ({key})", { key: sendKeyHint })
                                        : isRunning
                                          ? t("Queue follow-up ({key})", { key: sendKeyHint })
                                          : t("Send message ({key})", { key: sendKeyHint })
                                }
                                disabled={!canSubmit}
                                onClick={() => submit(isRunning ? primaryRunMode : "followUp")}
                            >
                                <Ic.ArrowUpIcon size={15} />
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {mobileSheetOpen && (
                <>
                    <div
                        className="composer-mobile-sheet-backdrop"
                        data-testid="composer-mobile-sheet-backdrop"
                        aria-hidden="true"
                        onClick={() => setMobileSheetOpen(false)}
                    />
                    <div
                        className="composer-mobile-sheet"
                        role="dialog"
                        aria-modal="true"
                        aria-label={t("Composer options")}
                        data-testid="composer-mobile-sheet"
                    >
                        <div className="composer-mobile-sheet-handle" aria-hidden="true" />
                        <div className="composer-mobile-sheet-head">
                            <span className="composer-mobile-sheet-title">
                                {t("Composer options")}
                            </span>
                            <button
                                type="button"
                                className="composer-mobile-sheet-close"
                                aria-label={t("Close")}
                                onClick={() => setMobileSheetOpen(false)}
                            >
                                <Ic.XIcon size={15} />
                            </button>
                        </div>

                        {(onUploadAttachment ||
                            draft.trim() ||
                            hasStash ||
                            (leftActionLabel && onLeftAction)) && (
                            <div className="composer-mobile-sheet-section">
                                <div className="composer-mobile-sheet-quick">
                                    {onUploadAttachment && (
                                        <button
                                            type="button"
                                            className="composer-mobile-quick-btn"
                                            data-testid="mobile-sheet-attach-btn"
                                            disabled={disabled}
                                            onClick={() => {
                                                setMobileSheetOpen(false);
                                                fileRef.current?.click();
                                            }}
                                        >
                                            <Ic.PaperclipIcon size={15} />
                                            <span>{t("Attach file")}</span>
                                        </button>
                                    )}
                                    {(draft.trim() || hasStash) && (
                                        <button
                                            type="button"
                                            className={`composer-mobile-quick-btn${hasStash ? " composer-mobile-quick-btn--accent" : ""}`}
                                            data-testid="mobile-sheet-stash-btn"
                                            disabled={disabled}
                                            onClick={() => {
                                                toggleStash();
                                                setMobileSheetOpen(false);
                                            }}
                                        >
                                            <Ic.ArchiveIcon size={15} />
                                            <span>{stashLabel}</span>
                                        </button>
                                    )}
                                    {leftActionLabel && onLeftAction && (
                                        <button
                                            type="button"
                                            className="composer-mobile-quick-btn"
                                            data-testid="mobile-sheet-left-action-btn"
                                            disabled={disabled}
                                            onClick={() => {
                                                setMobileSheetOpen(false);
                                                onLeftAction();
                                            }}
                                        >
                                            <Ic.FolderPlusIcon size={15} />
                                            <span>{leftActionLabel}</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                        )}

                        <div className="composer-mobile-sheet-section">
                            <div className="composer-mobile-sheet-label">
                                {t("Model & Thinking")}
                            </div>
                            <button
                                type="button"
                                className="composer-mobile-model-row"
                                data-model-picker-trigger="true"
                                data-testid="mobile-sheet-model-btn"
                                disabled={disabled}
                                onClick={() => {
                                    setMobileSheetOpen(false);
                                    setPermOpen(false);
                                    setModelOpen(true);
                                    onModelPickerOpenChange?.(true);
                                }}
                            >
                                <span className="composer-mobile-model-row-left">
                                    {activeDriver && (
                                        <Ic.ProviderGlyph
                                            driver={activeDriver.config.driver}
                                            hint={`${activeDriver.config.name} ${activeDriver.config.command ?? ""}`}
                                            accountTag={activeDriver.config.accountTag}
                                            size={16}
                                        />
                                    )}
                                    <span className="composer-mobile-model-name">
                                        {Fmt.resolveFriendlyModelLabel(activeDriver, selectedModel)}
                                    </span>
                                    {reasoningEffort && reasoningEffort !== "none" && (
                                        <span className="composer-effort-tag">
                                            {Fmt.formatReasoningEffortLabel(reasoningEffort)}
                                        </span>
                                    )}
                                </span>
                                <Ic.ChevronRightIcon size={14} />
                            </button>
                        </div>

                        <div className="composer-mobile-sheet-section">
                            <div className="composer-mobile-sheet-label">
                                {t("Environment & Branch")}
                            </div>
                            <div className="composer-mobile-sheet-env">
                                {branchSlot ?? (
                                    <div className="composer-env-meta" dir="ltr">
                                        {worktreeBranch ? (
                                            <Ic.GitBranchIcon size={13} />
                                        ) : (
                                            <Ic.FolderIcon size={13} />
                                        )}
                                        <span>{instanceName}</span>
                                        <span className="meta-dot">·</span>
                                        <span>{worktreeBranch ?? t("Local copy")}</span>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div
                            className="composer-mobile-sheet-section"
                            data-testid="mobile-sheet-permissions"
                        >
                            <div className="composer-mobile-sheet-label">{t("Permissions")}</div>
                            <div
                                className="composer-perm-segmented composer-perm-segmented--4"
                                role="radiogroup"
                                aria-label={t("Approval profile")}
                            >
                                {MOBILE_APPROVAL_OPTS.map(([val, label, icon]) => {
                                    const sel = approvalProfile === val;
                                    return (
                                        <button
                                            key={val}
                                            type="button"
                                            role="radio"
                                            aria-checked={sel}
                                            className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}`}
                                            onClick={() => onChangeApprovalProfile(val)}
                                        >
                                            <span className="composer-perm-seg-icon">{icon}</span>
                                            <span className="composer-perm-seg-label">
                                                {t(label)}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                            <div className="composer-mobile-sheet-label">{t("DevShell Tools")}</div>
                            <div
                                className="composer-perm-segmented composer-perm-segmented--3"
                                role="radiogroup"
                                aria-label={t("DevShell tools mode")}
                            >
                                {MOBILE_EXEC_OPTS.map(([val, label, icon]) => {
                                    const sel = executionMode === val;
                                    const dis = val === "devshell-strict" && !supportsStrictMode;
                                    return (
                                        <button
                                            key={val}
                                            type="button"
                                            role="radio"
                                            aria-checked={sel}
                                            disabled={dis}
                                            className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}${dis ? " composer-perm-seg-btn--disabled" : ""}`}
                                            onClick={() => !dis && onChangeExecutionMode(val)}
                                        >
                                            <span className="composer-perm-seg-icon">{icon}</span>
                                            <span className="composer-perm-seg-label">
                                                {t(label)}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                            {isRemoteWorkspace && executionMode === "devshell-disabled" && (
                                <div className="composer-perm-warning" role="status">
                                    <Ic.ShieldAlertIcon
                                        size={13}
                                        className="composer-perm-warning-icon"
                                    />
                                    <span>
                                        {t(
                                            "Remote workspace: DevShell off disables remote file/shell access.",
                                        )}
                                    </span>
                                </div>
                            )}
                        </div>
                    </div>
                </>
            )}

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
                            <span>{worktreeBranch ?? t("Local copy")}</span>
                        </div>
                    )}
                </div>
                <button
                    type="button"
                    className={`composer-perm-summary${isCustomPerms ? " composer-perm-summary--custom" : ""}${permOpen ? " composer-perm-summary--open" : ""}`}
                    data-perm-popover-trigger="true"
                    data-testid="composer-perm-summary"
                    aria-label={t("Permission and sandbox settings")}
                    aria-expanded={permOpen}
                    title={
                        isCustomPerms
                            ? t("Custom permissions & DevShell mode (differs from global defaults)")
                            : t("Change approval profile & DevShell tools mode")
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
                            ? t("DevShell Off")
                            : Fmt.formatExecutionModeLabel(executionMode, "long")}
                    </span>
                </button>
            </div>
        </div>
    );
}
