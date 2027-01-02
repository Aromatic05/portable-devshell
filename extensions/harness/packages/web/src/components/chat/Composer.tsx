import {
    filterSlashCommands,
    parseSlashCommand,
    selectDraftCanSend,
    selectThreadDraft,
    type DraftAttachment,
} from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    AttachmentRef,
    ExecutionMode,
    ReasoningEffort,
    SkillInfo,
    Turn,
    WorkspaceFileEntry,
} from "@portable-devshell/harness-contracts";
import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ChangeEvent,
    type ClipboardEvent,
    type DragEvent,
    type KeyboardEvent,
} from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { buildAttachmentUrl, type EndpointConfig } from "../../lib/endpoint.js";
import {
    collectDriverModels,
    formatApprovalProfileLabel,
    formatApprovalProfileShortLabel,
    formatExecutionModeLabel,
    formatReasoningEffortLabel,
    formatShortModelLabel,
    pickBestDefaultDriver,
    toReadyDraftAttachments,
} from "../../lib/format.js";
import {
    pushPromptStash,
    readPromptStash,
    removePromptStash,
    type PromptStashEntry,
} from "../../lib/promptStash.js";
import { formatQuotePreview } from "../../lib/quote.js";
import styles from "../../styles/Chat.module.css";
import { Dialog } from "../ui/Dialog.js";
import {
    ArchiveIcon,
    ArrowUpIcon,
    ChevronDownIcon,
    FolderIcon,
    GitBranchIcon,
    MonitorIcon,
    PaperclipIcon,
    PencilIcon,
    PlusIcon,
    ProviderGlyph,
    QuoteIcon,
    ShieldIcon,
    StopIcon,
    XIcon,
} from "../ui/Icons.js";
import { Btn, IconBtn, Spinner, Tag } from "../ui/Primitives.js";
import { BranchToolbar } from "./BranchToolbar.js";
import { ComposerPermissionsPopover, PermissionsControls } from "./ComposerPermissionsPopover.js";
import {
    ComposerTriggerPopover,
    type TriggerKind,
    type TriggerSourceBadge,
    type TriggerSuggestion,
} from "./ComposerTriggerPopover.js";
import { PromptStashPopover } from "./PromptStashPopover.js";

const ModelPickerPopover = lazy(() =>
    import("./ModelPickerPopover.js").then((m) => ({ default: m.ModelPickerPopover })),
);

const DRAFT_SYNC_DEBOUNCE_MS = 120;

export interface ComposerProps {
    readonly mode?: "thread" | "launchpad";
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly surface?: "main" | "sidechat" | "subagent";
    readonly compact?: boolean;
    readonly launchpadProjectId?: string;
    readonly onCreateThread?: () => Promise<string | undefined>;
    readonly onOpenTerminal?: () => void;
    readonly customPlaceholder?: string;
}

interface ComposerUiState {
    readonly openPopover: "none" | "model" | "perm" | "stash" | "mobile_sheet";
    readonly triggerDismissed: boolean;
    readonly triggerIdx: number;
    readonly fileHits: readonly WorkspaceFileEntry[];
    readonly fileLoading: boolean;
    readonly dragOver: boolean;
    readonly sending: boolean;
    readonly isMobile: boolean;
    readonly launchText: string;
    readonly launchDriverId?: string;
    readonly launchModel?: string;
    readonly launchReasoning?: ReasoningEffort;
    readonly launchApproval?: ApprovalProfile;
    readonly launchExecMode?: ExecutionMode;
    readonly launchWorktree?: boolean;
    readonly launchAttachments: readonly AttachmentRef[];
    readonly launchUploadingCount: number;
}

interface ActiveTrigger {
    readonly kind: TriggerKind;
    readonly query: string;
    readonly start: number;
    readonly end: number;
}

const LAUNCHPAD_SLASH = new Set([
    "model",
    "approval",
    "mode",
    "reasoning",
    "memory",
    "approvals",
    "bots",
    "settings",
    "sessions",
    "new",
    "clear",
    "help",
]);
const IMMEDIATE_SLASH = new Set([
    "compact",
    "abort",
    "stop",
    "clear",
    "diff",
    "files",
    "terminal",
    "subagents",
    "agents",
    "settings",
    "sessions",
    "settle",
    "bots",
    "approvals",
    "usage",
    "help",
    "memory",
    "host",
]);
const SLASH_SHEET = {
    diff: "diff",
    files: "files",
    subagents: "subagents",
} as const;
const SLASH_OVERLAY = {
    approvals: "inbox",
    usage: "session_details",
    help: "shortcuts",
    sessions: "palette",
} as const;

const skillBadge = (s: SkillInfo["source"]): TriggerSourceBadge =>
    s === "project" ? "Project" : s === "user" ? "Personal" : "System";

function detectTrigger(text: string, caret: number): ActiveTrigger | null {
    const pos = Math.max(0, Math.min(caret, text.length));
    if (text.startsWith("/") && !/\s/u.test(text.slice(0, pos))) {
        return { kind: "/", query: text.slice(1, pos), start: 0, end: pos };
    }
    const m = /(?:^|\s)([$@])([^\s$@]*)$/u.exec(text.slice(0, pos));
    if (!m) return null;
    const query = m[2] ?? "";
    return { kind: m[1] as "$" | "@", query, start: pos - query.length - 1, end: pos };
}

function QueuedTurnsBar({
    turns,
    onEdit,
    onSendNow,
    onCancel,
}: {
    readonly turns: readonly Turn[];
    readonly onEdit: (tr: Turn) => void;
    readonly onSendNow: (id: string) => void;
    readonly onCancel: (id: string) => void;
}) {
    const { t } = useI18n();
    if (turns.length === 0) return null;
    return (
        <div className="h-col" style={{ gap: 4 }}>
            {turns.map((qt, idx) => (
                <div key={qt.id} className={styles.queuedRow}>
                    <span className="h-row h-grow">
                        <Tag variant="amber">
                            {idx === 0
                                ? t("Queued ({count})", { count: turns.length })
                                : `#${idx + 1}`}
                        </Tag>
                        <span className="h-ellipsis">{qt.prompt}</span>
                    </span>
                    <span className="h-row">
                        <IconBtn label={t("Edit")} onClick={() => onEdit(qt)}>
                            <PencilIcon size={12} />
                        </IconBtn>
                        <IconBtn label={t("Send now")} onClick={() => onSendNow(qt.id)}>
                            <ArrowUpIcon size={12} />
                        </IconBtn>
                        <IconBtn label={t("Cancel")} onClick={() => onCancel(qt.id)}>
                            <XIcon size={12} />
                        </IconBtn>
                    </span>
                </div>
            ))}
        </div>
    );
}

function AttachmentStrip({
    endpoint,
    launchAttachments,
    draftAttachments,
    isLaunchpad,
    onRemoveLaunch,
    onRemoveDraft,
}: {
    readonly endpoint: EndpointConfig;
    readonly launchAttachments: readonly AttachmentRef[];
    readonly draftAttachments: readonly DraftAttachment[];
    readonly isLaunchpad: boolean;
    readonly onRemoveLaunch: (id: string) => void;
    readonly onRemoveDraft: (localId: string) => void;
}) {
    const { t } = useI18n();
    const list = isLaunchpad
        ? launchAttachments.map((a) => ({
              key: a.id,
              name: a.name,
              mime: a.mimeType,
              status: "ready" as const,
              url: buildAttachmentUrl(endpoint, a.id, a.url),
              remove: () => onRemoveLaunch(a.id),
          }))
        : draftAttachments.map((a) => ({
              key: a.localId,
              name: a.name,
              mime: a.mimeType,
              status: a.uploadStatus,
              url: a.attachment
                  ? buildAttachmentUrl(endpoint, a.attachment.id, a.attachment.url)
                  : "",
              remove: () => onRemoveDraft(a.localId),
          }));
    if (list.length === 0) return null;
    return (
        <div className={styles.attachmentRow}>
            {list.map((a) => (
                <span key={a.key} className={styles.attachmentPill}>
                    {a.status === "uploading" ? (
                        <Spinner size={11} />
                    ) : a.url && a.mime.startsWith("image/") ? (
                        <img src={a.url} alt={a.name} className={styles.attachmentThumb} />
                    ) : (
                        <PaperclipIcon size={11} />
                    )}
                    <span className="h-ellipsis">{a.name}</span>
                    {a.status === "error" && <Tag variant="rose">{t("Upload failed")}</Tag>}
                    <button
                        type="button"
                        className={styles.attachmentRemoveBtn}
                        aria-label={`${t("Remove")} ${a.name}`}
                        onClick={a.remove}
                    >
                        <XIcon size={10} />
                    </button>
                </span>
            ))}
        </div>
    );
}

export function Composer({
    mode = "thread",
    sessionId,
    threadId,
    surface = "main",
    compact = false,
    launchpadProjectId,
    onCreateThread,
    onOpenTerminal,
    customPlaceholder,
}: ComposerProps) {
    const { client, endpoint, notify, openSettings, openNewThread } = useHarnessClient();
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const isCreateOnSend = Boolean(!threadId && onCreateThread);
    const isLaunchpad = mode === "launchpad" || (!isCreateOnSend && (!sessionId || !threadId));
    const usesLocalDraft = isLaunchpad || isCreateOnSend;

    const {
        pendingSwitchDriverId,
        pendingSwitchModel,
        hasThread,
        threadStatus,
        threadModel,
        threadDriverId,
        threadReasoning,
        threadBackingKind,
        threadApproval,
        threadExecMode,
        threadCanInteract,
        threadCanInterrupt,
        project,
        draft,
        drivers,
        skills,
        turns,
        defaultDriverInstanceId,
        defaultWorktree,
        defaultApprovalProfile,
        defaultExecutionMode,
        defaultReasoningEffort,
        followUpBehavior,
        sendShortcut,
    } = useHarnessSelector((state) => {
        const sess = !isLaunchpad && sessionId ? state.server.sessions[sessionId] : undefined;
        const thr = !usesLocalDraft && threadId ? state.server.threads[threadId] : undefined;
        const proj = isLaunchpad
            ? launchpadProjectId
                ? state.server.projects[launchpadProjectId]
                : undefined
            : sess
              ? state.server.projects[sess.projectId]
              : undefined;
        const ps = surface === "main" ? sess?.pendingSwitch : undefined;
        const s = state.server.settings;
        return {
            pendingSwitchDriverId: ps?.targetDriverInstanceId,
            pendingSwitchModel: ps?.targetModel,
            hasThread: Boolean(thr),
            threadStatus: thr?.status,
            threadModel: thr?.model,
            threadDriverId: thr?.driverInstanceId,
            threadReasoning: thr?.reasoningEffort,
            threadBackingKind: thr?.backing.kind,
            threadApproval: thr?.backing.kind === "owned" ? thr.backing.approvalProfile : undefined,
            threadExecMode: thr?.backing.kind === "owned" ? thr.backing.executionMode : undefined,
            threadCanInteract:
                thr?.backing.kind === "projected" ? thr.backing.capabilities.canInteract : true,
            threadCanInterrupt:
                thr?.backing.kind === "projected" ? thr.backing.capabilities.canInterrupt : false,
            project: proj,
            draft: !usesLocalDraft && threadId ? selectThreadDraft(state, threadId) : undefined,
            drivers: state.server.drivers,
            skills: state.server.skills,
            turns: !isLaunchpad && threadId ? state.server.turnsByThread[threadId] : undefined,
            defaultDriverInstanceId: s.defaultDriverInstanceId,
            defaultWorktree: s.defaultWorktree,
            defaultApprovalProfile: s.defaultApprovalProfile,
            defaultExecutionMode: s.defaultExecutionMode,
            defaultReasoningEffort: s.defaultReasoningEffort,
            followUpBehavior: s.followUpBehavior,
            sendShortcut: s.sendShortcut,
        };
    }, shallowEqual);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const modelBtnRef = useRef<HTMLButtonElement | null>(null);
    const permBtnRef = useRef<HTMLButtonElement | null>(null);
    const stashBtnRef = useRef<HTMLButtonElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const caretRef = useRef(0);
    const [stashEntries, setStashEntries] = useState<readonly PromptStashEntry[]>(() =>
        readPromptStash(project?.id),
    );

    const [ui, setUi] = useState<ComposerUiState>(() => ({
        openPopover: "none",
        triggerDismissed: false,
        triggerIdx: 0,
        fileHits: [],
        fileLoading: false,
        dragOver: false,
        sending: false,
        isMobile:
            typeof window !== "undefined" &&
            typeof window.matchMedia === "function" &&
            window.matchMedia("(max-width: 768px)").matches,
        launchText: "",
        launchAttachments: [],
        launchUploadingCount: 0,
    }));
    const patch = (p: Partial<ComposerUiState>) => setUi((prev) => ({ ...prev, ...p }));

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const mql = window.matchMedia("(max-width: 768px)");
        const onChange = (e: MediaQueryListEvent) => patch({ isMobile: e.matches });
        mql.addEventListener("change", onChange);
        return () => mql.removeEventListener("change", onChange);
    }, []);

    const storeDraftText = draft?.text ?? "";
    const [localDraftText, setLocalDraftText] = useState(storeDraftText);
    const prevThreadIdRef = useRef(threadId);
    const lastSyncedTextRef = useRef(storeDraftText);
    const pendingSyncRef = useRef<{
        readonly threadId: string;
        readonly text: string;
        readonly timer: number;
    } | null>(null);

    const flushDraftSync = useCallback(
        (overrideText?: string) => {
            const pending = pendingSyncRef.current;
            if (pending) {
                window.clearTimeout(pending.timer);
                pendingSyncRef.current = null;
            }
            if (usesLocalDraft && !pending) return;
            const targetTid =
                overrideText !== undefined ? threadId : (pending?.threadId ?? threadId);
            const targetText = overrideText ?? pending?.text;
            if (!targetTid || targetText === undefined) return;
            if (targetTid === threadId) lastSyncedTextRef.current = targetText;
            const curStoreText = client.store.getState().ui.draftsByThread[targetTid]?.text ?? "";
            if (targetText !== curStoreText) client.setDraftText(targetTid, targetText);
        },
        [client, threadId, usesLocalDraft],
    );

    useEffect(() => {
        if (usesLocalDraft) return undefined;
        const switchedThread = prevThreadIdRef.current !== threadId;
        prevThreadIdRef.current = threadId;
        if (switchedThread || storeDraftText !== lastSyncedTextRef.current) {
            if (pendingSyncRef.current) {
                window.clearTimeout(pendingSyncRef.current.timer);
                pendingSyncRef.current = null;
            }
            lastSyncedTextRef.current = storeDraftText;
            setLocalDraftText(storeDraftText);
        }
        return undefined;
    }, [storeDraftText, threadId, usesLocalDraft]);

    useEffect(() => () => flushDraftSync(), [flushDraftSync]);

    const text = usesLocalDraft ? ui.launchText : localDraftText;

    const setText = useCallback(
        (next: string, immediate = false) => {
            if (usesLocalDraft) {
                setUi((p) => ({ ...p, launchText: next, triggerDismissed: false }));
                return;
            }
            if (!threadId) return;
            setLocalDraftText(next);
            setUi((p) => (p.triggerDismissed ? { ...p, triggerDismissed: false } : p));
            if (pendingSyncRef.current) {
                window.clearTimeout(pendingSyncRef.current.timer);
                pendingSyncRef.current = null;
            }
            if (immediate) {
                lastSyncedTextRef.current = next;
                client.setDraftText(threadId, next);
            } else {
                const tid = threadId;
                const timer = window.setTimeout(() => {
                    pendingSyncRef.current = null;
                    lastSyncedTextRef.current = next;
                    client.setDraftText(tid, next);
                }, DRAFT_SYNC_DEBOUNCE_MS);
                pendingSyncRef.current = { threadId: tid, text: next, timer };
            }
        },
        [client, usesLocalDraft, threadId],
    );

    useEffect(() => {
        setStashEntries(readPromptStash(project?.id));
    }, [project?.id]);

    const focusTextareaEnd = useCallback((len: number) => {
        window.requestAnimationFrame(() => {
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(len, len);
        });
    }, []);

    const handleStashCurrent = useCallback(() => {
        const trimmed = text.trim();
        if (!trimmed) return;
        setStashEntries(pushPromptStash(project?.id, trimmed));
        setText("", true);
        patch({ openPopover: "none" });
        notify(t("Draft stashed"), "info");
    }, [notify, project?.id, setText, t, text]);

    const handlePopStash = useCallback(
        (entry: PromptStashEntry) => {
            setStashEntries(removePromptStash(project?.id, entry.id));
            setText(entry.text, true);
            patch({ openPopover: "none" });
            focusTextareaEnd(entry.text.length);
        },
        [focusTextareaEnd, project?.id, setText],
    );

    const handleInsertStash = useCallback(
        (entry: PromptStashEntry) => {
            const next = text.trim().length > 0 ? `${text.trimEnd()}\n${entry.text}` : entry.text;
            setText(next, true);
            patch({ openPopover: "none" });
            focusTextareaEnd(next.length);
        },
        [focusTextareaEnd, setText, text],
    );

    const handleDeleteStash = useCallback(
        (id: string) => setStashEntries(removePromptStash(project?.id, id)),
        [project?.id],
    );

    useEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${Math.min(el.scrollHeight, ui.isMobile ? 120 : 220)}px`;
    }, [text, ui.isMobile]);

    useEffect(() => {
        if (!isLaunchpad) return;
        patch({
            launchDriverId: project?.defaults?.driverInstanceId,
            launchModel: project?.defaults?.model,
            launchApproval: project?.defaults?.approvalProfile,
            launchExecMode: project?.defaults?.executionMode,
            launchReasoning: project?.defaults?.reasoningEffort,
            launchWorktree: Boolean(project?.worktreePolicy?.enabledByDefault ?? defaultWorktree),
        });
    }, [isLaunchpad, launchpadProjectId, project, defaultWorktree]);

    const enabledDrivers = useMemo(
        () => Object.values(drivers).filter((d) => d.enabled),
        [drivers],
    );
    const defaultDriver = useMemo(
        () =>
            (defaultDriverInstanceId ? drivers[defaultDriverInstanceId] : undefined) ??
            pickBestDefaultDriver(enabledDrivers),
        [enabledDrivers, drivers, defaultDriverInstanceId],
    );

    const effDriverId = isLaunchpad
        ? (ui.launchDriverId ?? project?.defaults?.driverInstanceId ?? defaultDriver?.id ?? "")
        : (pendingSwitchDriverId ?? threadDriverId ?? defaultDriver?.id ?? "");
    const effDriver = effDriverId ? drivers[effDriverId] : defaultDriver;
    const effModel = isLaunchpad
        ? (ui.launchModel ??
          project?.defaults?.model ??
          effDriver?.defaultModel ??
          collectDriverModels(effDriver)[0]?.id ??
          "")
        : (pendingSwitchModel ??
          threadModel ??
          effDriver?.defaultModel ??
          collectDriverModels(effDriver)[0]?.id ??
          "");

    const isOwned = isLaunchpad || threadBackingKind === "owned";
    const isProjectedReadOnly = !isLaunchpad && !threadCanInteract;
    const canInterruptProjected = !isLaunchpad && threadCanInterrupt;
    const isRunning = !isLaunchpad && threadStatus === "running";

    const effApproval: ApprovalProfile = isLaunchpad
        ? (ui.launchApproval ?? project?.defaults?.approvalProfile ?? defaultApprovalProfile)
        : (threadApproval ?? defaultApprovalProfile);
    const effExecMode: ExecutionMode = isLaunchpad
        ? (ui.launchExecMode ?? project?.defaults?.executionMode ?? defaultExecutionMode)
        : (threadExecMode ?? defaultExecutionMode);
    const effReasoning = isLaunchpad
        ? (ui.launchReasoning ??
          project?.defaults?.reasoningEffort ??
          effDriver?.defaultReasoningEffort ??
          defaultReasoningEffort)
        : (threadReasoning ?? effDriver?.defaultReasoningEffort);

    const modelInfo = useMemo(
        () => collectDriverModels(effDriver).find((m) => m.id === effModel),
        [effDriver, effModel],
    );
    const supportedReasoning = modelInfo?.reasoningLevels ?? [];
    const supportsStrict = Boolean(
        effDriver?.capabilities?.includes("strict-mode") ||
        effDriver?.kind === "native" ||
        effDriver?.kind === "claude" ||
        effDriver?.kind === "codex",
    );
    const isRemoteWorkspace = Boolean(project?.instance && project.instance !== "local");

    const queuedTurns = useMemo(() => (turns ?? []).filter((tr) => tr.state === "queued"), [turns]);

    const trigger = useMemo(
        () =>
            ui.triggerDismissed || isProjectedReadOnly
                ? null
                : detectTrigger(text, caretRef.current || text.length),
        [text, ui.triggerDismissed, isProjectedReadOnly],
    );

    useEffect(() => {
        if (!trigger || trigger.kind !== "@") {
            if (ui.fileHits.length > 0 || ui.fileLoading)
                patch({ fileHits: [], fileLoading: false });
            return undefined;
        }
        const ctrl = new AbortController();
        patch({ fileLoading: true });
        const timer = window.setTimeout(() => {
            void client.workspace
                .searchFiles(
                    {
                        ...(sessionId ? { sessionId } : {}),
                        ...(threadId ? { threadId } : {}),
                        ...(project?.id ? { projectId: project.id } : {}),
                        query: trigger.query,
                        limit: 20,
                    },
                    { signal: ctrl.signal },
                )
                .then(
                    (hits) =>
                        !ctrl.signal.aborted &&
                        patch({ fileHits: hits, fileLoading: false, triggerIdx: 0 }),
                )
                .catch(() => !ctrl.signal.aborted && patch({ fileLoading: false }));
        }, 140);
        return () => {
            ctrl.abort();
            window.clearTimeout(timer);
        };
    }, [client.workspace, project?.id, sessionId, threadId, trigger?.kind, trigger?.query]);

    const triggerItems = useMemo<readonly TriggerSuggestion[]>(() => {
        if (!trigger) return [];
        if (trigger.kind === "@") {
            return ui.fileHits.map((f) => ({
                id: `file:${f.path}`,
                kind: "@",
                name: f.path,
                description: f.isDirectory ? t("Workspace") : "",
                insertText: `@${f.path} `,
                sourceBadge: "File",
            }));
        }
        return filterSlashCommands(`${trigger.kind}${trigger.query}`, "web", skills, trigger.kind)
            .filter((c) => c.kind !== "builtin" || !isLaunchpad || LAUNCHPAD_SLASH.has(c.name))
            .map((c) => {
                const sk =
                    c.kind === "skill"
                        ? skills.find((s) => s.name === c.name || `skill:${s.name}` === c.name)
                        : undefined;
                const description = c.kind === "builtin" ? t(c.description) : c.description;
                return {
                    id: `${c.kind}:${c.command}`,
                    kind: trigger.kind,
                    name: c.command,
                    description,
                    insertText: `${c.command} `,
                    sourceBadge: sk ? skillBadge(sk.source) : "Harness",
                    ...(sk?.argumentHint ? { argumentHint: sk.argumentHint } : {}),
                    immediateCommand:
                        c.kind === "builtin" &&
                        IMMEDIATE_SLASH.has(c.name) &&
                        (!isLaunchpad || LAUNCHPAD_SLASH.has(c.name)),
                };
            });
    }, [isLaunchpad, skills, t, trigger, ui.fileHits]);

    const clampedIdx =
        triggerItems.length > 0 ? Math.min(ui.triggerIdx, triggerItems.length - 1) : 0;

    const handleFiles = async (files: readonly File[]) => {
        if (!files.length) return;
        if (usesLocalDraft) {
            setUi((p) => ({ ...p, launchUploadingCount: p.launchUploadingCount + files.length }));
            for (const file of files) {
                try {
                    const att = await client.uploadStandaloneAttachment(file, file.name);
                    setUi((p) => ({ ...p, launchAttachments: [...p.launchAttachments, att] }));
                } catch (err) {
                    notify(
                        err instanceof Error ? err.message : t("Failed to upload attachment."),
                        "error",
                    );
                } finally {
                    setUi((p) => ({
                        ...p,
                        launchUploadingCount: Math.max(0, p.launchUploadingCount - 1),
                    }));
                }
            }
            return;
        }
        if (!threadId) return;
        for (const f of files) {
            void client.uploadAttachment(threadId, {
                name: f.name || "attachment",
                mimeType: f.type || "application/octet-stream",
                size: f.size,
                data: f,
            });
        }
    };

    const handleSelectModel = (drvId: string, mId: string) => {
        if (isLaunchpad) return patch({ launchDriverId: drvId, launchModel: mId });
        if (!sessionId || !threadId || !hasThread) return;
        if (drvId !== threadDriverId) {
            if (surface !== "main")
                return void notify(
                    t("Cross-driver switching is only available on the main thread"),
                    "info",
                );
            void runAction(() =>
                client.sessions.switchDriver({
                    sessionId,
                    targetDriverInstanceId: drvId,
                    targetModel: mId,
                }),
            );
        } else {
            void runAction(async () => {
                if (pendingSwitchDriverId) {
                    await client.sessions.cancelPendingSwitch({ sessionId });
                }
                if (mId !== threadModel) {
                    await client.threads.setConfig({ threadId, model: mId });
                }
            });
        }
    };

    const handleReasoning = (effort: ReasoningEffort) => {
        if (isLaunchpad) patch({ launchReasoning: effort });
        else if (threadId && isOwned)
            void runAction(() => client.threads.setConfig({ threadId, reasoningEffort: effort }));
    };
    const handleApproval = (profile: ApprovalProfile) => {
        if (isLaunchpad) patch({ launchApproval: profile });
        else if (threadId && isOwned)
            void runAction(() => client.threads.setConfig({ threadId, approvalProfile: profile }));
    };
    const handleExecMode = (execMode: ExecutionMode) => {
        if (isLaunchpad) patch({ launchExecMode: execMode });
        else if (threadId && isOwned)
            void runAction(() => client.threads.setConfig({ threadId, executionMode: execMode }));
    };

    const executeSlash = async (raw: string): Promise<boolean> => {
        const parsed = parseSlashCommand(raw, "web");
        if (!parsed?.spec) return false;
        const { name: cmd } = parsed.spec;
        const args = parsed.rawArgs;
        const clearInput = () => {
            setText("", true);
        };
        const handled = (fn?: () => void): true => {
            fn?.();
            clearInput();
            return true;
        };

        // Commands supported in both Launchpad and active thread modes
        if (cmd === "settings") return handled(() => openSettings("general"));
        if (cmd === "memory") return handled(() => openSettings("memory"));
        if (cmd === "host") return handled(() => openSettings("environments"));
        if (cmd === "bots") return handled(() => client.navigate({ view: "bots" }));
        if (cmd === "new")
            return handled(() =>
                openNewThread({
                    mode: "session",
                    ...(project?.id ? { projectId: project.id } : {}),
                }),
            );
        if (cmd === "model") {
            return handled(() => {
                if (!args) patch({ openPopover: "model" });
                else {
                    const c = args.indexOf(":");
                    handleSelectModel(
                        c > 0 ? args.slice(0, c) : effDriverId,
                        c > 0 ? args.slice(c + 1) : args,
                    );
                }
            });
        }
        if (
            cmd === "mode" &&
            (args === "devshell-strict" || args === "local-hybrid" || args === "local-only")
        )
            return handled(() => handleExecMode(args));
        if (
            cmd === "approval" &&
            (args === "auto" || args === "workspace-auto" || args === "plan" || args === "ask")
        )
            return handled(() => handleApproval(args));
        if (
            cmd === "reasoning" &&
            (args === "low" ||
                args === "medium" ||
                args === "high" ||
                args === "xhigh" ||
                args === "max")
        )
            return handled(() => handleReasoning(args));
        if (cmd === "approvals" || cmd === "help" || cmd === "sessions")
            return handled(() => client.setOverlay(SLASH_OVERLAY[cmd]));
        if (cmd === "clear" && isLaunchpad) return handled();

        // Thread-only commands
        if (isLaunchpad || !sessionId || !threadId) return false;
        if (cmd === "terminal") {
            if (!onOpenTerminal) return false;
            return handled(() => onOpenTerminal());
        }
        if (cmd in SLASH_SHEET)
            return handled(() =>
                client.openSheetPanel(sessionId, SLASH_SHEET[cmd as keyof typeof SLASH_SHEET]),
            );
        if (cmd === "usage") return handled(() => client.setOverlay("session_details"));
        if (cmd === "compact")
            return handled(
                () =>
                    void runAction(
                        () => client.threads.compact({ threadId }),
                        t("Context compacted"),
                    ),
            );
        if (cmd === "handoff") {
            const targetDriverId = args.trim() || effDriverId;
            if (!targetDriverId || surface !== "main") return false;
            return handled(
                () =>
                    void runAction(() =>
                        client.sessions.switchDriver({
                            sessionId,
                            targetDriverInstanceId: targetDriverId,
                        }),
                    ),
            );
        }
        if (cmd === "abort")
            return handled(() => void runAction(() => client.threads.abort({ threadId })));
        if (cmd === "clear")
            return handled(() => void runAction(() => client.threads.clear({ threadId })));
        if (cmd === "settle")
            return handled(() => void runAction(() => client.sessions.settle({ sessionId })));
        if (cmd === "snooze") {
            const until =
                args === "off" ? null : new Date(Date.now() + 60 * 60 * 1000).toISOString();
            return handled(
                () => void runAction(() => client.inbox.snooze({ sessionId, snoozedUntil: until })),
            );
        }
        if (cmd === "title") {
            return handled(() => {
                void runAction(() =>
                    args
                        ? client.sessions.update({ sessionId, title: args, titleLocked: true })
                        : client.sessions.regenerateTitle({ sessionId }),
                );
            });
        }
        if (cmd === "steer" && args)
            return handled(
                () =>
                    void runAction(() =>
                        client.threads.send({ threadId, prompt: args, mode: "steer" }),
                    ),
            );
        if (cmd === "fork") {
            return handled(() => {
                void runAction(async () => {
                    const res = await client.sessions.fork({
                        sessionId,
                        threadId,
                        ...(args ? { title: args } : {}),
                    });
                    client.navigate({
                        view: "chat",
                        sessionId: res.session.id,
                        threadId: res.thread.id,
                    });
                });
            });
        }
        if (cmd === "side") {
            return handled(() => {
                client.openSheetPanel(sessionId, "side-chat");
                if (args) {
                    void runAction(async () => {
                        const created = await client.sessions.createSideChat({ sessionId });
                        client.setSheetState(sessionId, { selectedSideChatId: created.id });
                        await client.threads.send({ threadId: created.id, prompt: args });
                    });
                }
            });
        }
        return false;
    };

    const pickTrigger = (item: TriggerSuggestion) => {
        if (!trigger) return;
        if (item.immediateCommand) {
            patch({ triggerDismissed: true });
            void executeSlash(item.name);
            return;
        }
        const next = `${text.slice(0, trigger.start)}${item.insertText}${text.slice(trigger.end)}`;
        const pos = trigger.start + item.insertText.length;
        caretRef.current = pos;
        setText(next, true);
        patch({ triggerDismissed: true, triggerIdx: 0 });
        window.requestAnimationFrame(() => {
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(pos, pos);
        });
    };

    const effectiveDraft =
        !usesLocalDraft && threadId
            ? { ...(draft ?? { text: "", attachments: [] }), text }
            : undefined;
    const canSend = usesLocalDraft
        ? (ui.launchText.trim().length > 0 || ui.launchAttachments.length > 0) &&
          !ui.sending &&
          ui.launchUploadingCount === 0
        : Boolean(effectiveDraft && selectDraftCanSend(effectiveDraft)) && !ui.sending;

    const handleSend = async (altMode = false) => {
        if (!canSend) return;
        flushDraftSync(text);
        const trimmed = text.trim();
        if (isCreateOnSend && onCreateThread) {
            patch({ sending: true });
            try {
                await runAction(async () => {
                    const createdThreadId = await onCreateThread();
                    if (!createdThreadId) return;
                    const atts = ui.launchAttachments;
                    await client.threads.send({
                        threadId: createdThreadId,
                        prompt: trimmed,
                        ...(atts.length > 0 ? { attachments: atts } : {}),
                    });
                    patch({ launchText: "", launchAttachments: [] });
                });
            } finally {
                patch({ sending: false });
            }
            return;
        }
        if (isLaunchpad) {
            if (trimmed.startsWith("/") && (await executeSlash(trimmed))) return;
            patch({ sending: true });
            try {
                await runAction(async () => {
                    const projectId = project?.id ?? (await client.projects.openScratch()).id;
                    const created = await client.sessions.create({
                        projectId,
                        ...(effDriverId ? { driverInstanceId: effDriverId } : {}),
                        ...(effModel ? { model: effModel } : {}),
                        ...(effReasoning ? { reasoningEffort: effReasoning } : {}),
                        executionMode: effExecMode,
                        approvalProfile: effApproval,
                        useWorktree: Boolean(ui.launchWorktree),
                    });
                    const atts = ui.launchAttachments;
                    client.navigate({
                        view: "chat",
                        sessionId: created.session.id,
                        threadId: created.thread.id,
                    });
                    await client.threads.send({
                        threadId: created.thread.id,
                        prompt: trimmed,
                        ...(atts.length > 0 ? { attachments: atts } : {}),
                    });
                    patch({ launchText: "", launchAttachments: [] });
                });
            } finally {
                patch({ sending: false });
            }
            return;
        }
        if (!threadId) return;
        if (
            !draft?.editingTurnId &&
            !draft?.editingQueuedTurnId &&
            trimmed.startsWith("/") &&
            (await executeSlash(trimmed))
        )
            return;

        const pref = followUpBehavior ?? "steer";
        const sendMode = isRunning
            ? altMode
                ? pref === "steer"
                    ? "followUp"
                    : "steer"
                : pref === "steer"
                  ? "steer"
                  : "followUp"
            : undefined;
        patch({ sending: true });
        const optId =
            !draft?.editingTurnId && !draft?.editingQueuedTurnId && !isRunning
                ? client.addOptimisticMessage(threadId, trimmed).id
                : undefined;
        try {
            await client.sendDraft(threadId, sendMode ? { mode: sendMode } : {});
            if (prevThreadIdRef.current === threadId) {
                const clearedText = client.store.getState().ui.draftsByThread[threadId]?.text ?? "";
                lastSyncedTextRef.current = clearedText;
                setLocalDraftText(clearedText);
            }
        } catch (err) {
            if (optId) client.removeOptimisticMessage(threadId, optId);
            notify(err instanceof Error ? err.message : String(err), "error");
        } finally {
            patch({ sending: false });
        }
    };

    const handleStop = () => {
        if (!threadId) return;
        void runAction<unknown>(() => client.threads.abort({ threadId }));
    };

    const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (trigger && triggerItems.length > 0) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                return patch({
                    triggerIdx:
                        (clampedIdx + (e.key === "ArrowDown" ? 1 : -1) + triggerItems.length) %
                        triggerItems.length,
                });
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                if (triggerItems[clampedIdx]) pickTrigger(triggerItems[clampedIdx]!);
                return;
            }
        }
        if (trigger && e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            return patch({ triggerDismissed: true });
        }
        const sc = sendShortcut ?? "enter";
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
            if (text.trim().length > 0) {
                e.preventDefault();
                handleStashCurrent();
            }
            return;
        }
        const primary =
            sc === "mod-enter"
                ? e.key === "Enter" && mod && !e.altKey
                : e.key === "Enter" && !e.shiftKey && !mod && !e.altKey;
        const alt =
            isRunning &&
            e.key === "Enter" &&
            !e.shiftKey &&
            (sc === "mod-enter" ? e.altKey && mod : e.altKey || mod);
        if (primary || alt) {
            e.preventDefault();
            void handleSend(alt);
        }
    };

    const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
        const files = Array.from(e.clipboardData.items ?? [])
            .filter((i) => i.kind === "file")
            .map((i) => i.getAsFile())
            .filter((f): f is File => f !== null);
        if (files.length) {
            e.preventDefault();
            void handleFiles(files);
        }
    };

    if (isProjectedReadOnly) {
        return (
            <div className={`${styles.composerOuter} ${styles.composerOuterCompact}`}>
                <div className={styles.composerShell}>
                    <div className={styles.composerContextStrip}>
                        <span>{t("Read-only native subagent")}</span>
                        {isRunning && canInterruptProjected && (
                            <Btn
                                variant="danger"
                                size="xs"
                                icon={<StopIcon size={11} />}
                                onClick={handleStop}
                            >
                                {t("Interrupt")}
                            </Btn>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    const placeholder =
        customPlaceholder ??
        (ui.isMobile
            ? t("Ask anything... (/, $, @)")
            : surface === "subagent"
              ? t("Send message to subagent… (Enter to send)")
              : t("Ask anything... Type / commands, $ skills, or @ files"));
    const modelLabel = formatShortModelLabel(effDriver, effModel, effDriver?.kind);
    const pref = followUpBehavior ?? "steer";
    const sendKey = (sendShortcut ?? "enter") === "mod-enter" ? "⌘↵" : "↵";
    const altKey = (sendShortcut ?? "enter") === "mod-enter" ? "⌥⌘↵" : "⌥↵";
    const runningHint = isRunning
        ? t(
              pref === "steer"
                  ? "{send} to steer · {alt} to queue"
                  : "{send} to queue · {alt} to steer",
              { send: sendKey, alt: altKey },
          )
        : undefined;
    const outerCls = [
        styles.composerOuter,
        compact && styles.composerOuterCompact,
        isLaunchpad && styles.composerOuterLaunchpad,
    ]
        .filter(Boolean)
        .join(" ");

    const textareaEl = (
        <textarea
            ref={textareaRef}
            rows={ui.isMobile ? 1 : isLaunchpad ? 2 : 1}
            value={text}
            aria-label={t("Message prompt")}
            data-testid="composer-input"
            placeholder={placeholder}
            className={styles.composerTextarea}
            style={ui.isMobile ? { minHeight: 28, padding: "4px 0" } : undefined}
            onChange={(e) => {
                caretRef.current = e.target.selectionStart ?? e.target.value.length;
                setText(e.target.value);
            }}
            onBlur={() => flushDraftSync()}
            onSelect={(e) => {
                caretRef.current = e.currentTarget.selectionStart ?? 0;
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
        />
    );

    return (
        <div
            className={outerCls}
            onDragOver={(e) => {
                e.preventDefault();
                if (!ui.dragOver) patch({ dragOver: true });
            }}
            onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                    patch({ dragOver: false });
            }}
            onDrop={(e: DragEvent<HTMLDivElement>) => {
                e.preventDefault();
                patch({ dragOver: false });
                const fs = Array.from(e.dataTransfer.files ?? []);
                if (fs.length) void handleFiles(fs);
            }}
        >
            <div className={styles.composerShell}>
                {threadId && (
                    <QueuedTurnsBar
                        turns={queuedTurns}
                        onEdit={(qt) =>
                            client.setDraftEditing(threadId, {
                                editingQueuedTurnId: qt.id,
                                text: qt.prompt,
                                attachments: toReadyDraftAttachments(qt.attachments, "qedit"),
                            })
                        }
                        onSendNow={(id) =>
                            void runAction(() =>
                                client.threads.sendQueuedNow({ threadId, turnId: id }),
                            )
                        }
                        onCancel={(id) =>
                            void runAction(() =>
                                client.threads.cancelQueuedTurn({ threadId, turnId: id }),
                            )
                        }
                    />
                )}

                <div
                    ref={cardRef}
                    className={`${styles.composerCard}${ui.dragOver ? ` ${styles.composerCardDrag}` : ""}`}
                    style={{ position: "relative" }}
                >
                    <ComposerTriggerPopover
                        open={Boolean(trigger)}
                        kind={trigger?.kind ?? "/"}
                        query={trigger?.query ?? ""}
                        items={triggerItems}
                        activeIndex={clampedIdx}
                        loading={ui.fileLoading}
                        anchorRef={cardRef}
                        onHoverIndex={(triggerIdx) => patch({ triggerIdx })}
                        onSelect={pickTrigger}
                        onDismiss={() => patch({ triggerDismissed: true })}
                    />

                    {(draft?.editingTurnId || draft?.editingQueuedTurnId) && threadId && (
                        <div className={styles.composerContextStrip}>
                            <span className="h-row">
                                <PencilIcon size={12} />
                                <span>
                                    {t(
                                        draft.editingTurnId
                                            ? "Editing message to resend"
                                            : "Editing queued message",
                                    )}
                                </span>
                            </span>
                            <IconBtn
                                label={t("Cancel")}
                                onClick={() => client.clearDraft(threadId)}
                            >
                                <XIcon size={12} />
                            </IconBtn>
                        </div>
                    )}
                    {draft?.quote && threadId && (
                        <div
                            className={styles.composerContextStrip}
                            data-testid="composer-quote-chip"
                        >
                            <span className="h-row h-grow" style={{ minWidth: 0, gap: 6 }}>
                                <QuoteIcon size={12} style={{ flexShrink: 0 }} />
                                {draft.quote.source && (
                                    <span
                                        className={styles.quoteSourceBadge}
                                        data-testid="composer-quote-source"
                                        title={draft.quote.source}
                                    >
                                        {draft.quote.source}
                                    </span>
                                )}
                                <span className="h-ellipsis">
                                    {formatQuotePreview(draft.quote.text)}
                                </span>
                            </span>
                            <IconBtn
                                label={t("Dismiss")}
                                onClick={() => client.setDraftQuote(threadId, undefined)}
                            >
                                <XIcon size={12} />
                            </IconBtn>
                        </div>
                    )}
                    {draft?.sendError && (
                        <div className={styles.errorBox} role="alert">
                            {draft.sendError}
                        </div>
                    )}

                    <AttachmentStrip
                        endpoint={endpoint}
                        isLaunchpad={usesLocalDraft}
                        launchAttachments={ui.launchAttachments}
                        draftAttachments={draft?.attachments ?? []}
                        onRemoveLaunch={(id) =>
                            setUi((p) => ({
                                ...p,
                                launchAttachments: p.launchAttachments.filter((a) => a.id !== id),
                            }))
                        }
                        onRemoveDraft={(id) =>
                            threadId && client.removeDraftAttachment(threadId, id)
                        }
                    />

                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(e: ChangeEvent<HTMLInputElement>) => {
                            if (e.target.files?.length) {
                                void handleFiles(Array.from(e.target.files));
                                e.target.value = "";
                            }
                        }}
                    />

                    {ui.isMobile ? (
                        <div className="h-row" style={{ gap: 6 }}>
                            <IconBtn
                                label={t("Composer options")}
                                onClick={() =>
                                    patch({
                                        openPopover:
                                            ui.openPopover === "mobile_sheet"
                                                ? "none"
                                                : "mobile_sheet",
                                    })
                                }
                            >
                                <PlusIcon size={16} />
                            </IconBtn>
                            {textareaEl}
                            {isRunning && !text.trim() ? (
                                <button
                                    type="button"
                                    className={`${styles.composerSendBtn} ${styles.composerStopBtn}`}
                                    aria-label={t("Stop active run")}
                                    onClick={handleStop}
                                >
                                    <StopIcon size={12} />
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    className={styles.composerSendBtn}
                                    disabled={!canSend}
                                    data-testid="composer-send-btn"
                                    aria-label={isRunning ? t("Steer run") : t("Send message")}
                                    onClick={() => void handleSend(false)}
                                >
                                    <ArrowUpIcon size={15} />
                                </button>
                            )}
                        </div>
                    ) : (
                        <>
                            {textareaEl}
                            <div className={styles.composerBar}>
                                <div className={styles.composerBarLeft}>
                                    <IconBtn
                                        label={t("Attach file")}
                                        onClick={() => fileInputRef.current?.click()}
                                    >
                                        <PaperclipIcon size={14} />
                                    </IconBtn>
                                    <button
                                        ref={modelBtnRef}
                                        type="button"
                                        className={`${styles.composerModelPill}${pendingSwitchDriverId ? ` ${styles.composerPillActive}` : ""}`}
                                        aria-label={t("Select model and thinking level")}
                                        aria-expanded={ui.openPopover === "model"}
                                        data-testid="composer-model-btn"
                                        onClick={() =>
                                            patch({
                                                openPopover:
                                                    ui.openPopover === "model" ? "none" : "model",
                                            })
                                        }
                                    >
                                        <ProviderGlyph
                                            driver={effDriver?.kind}
                                            driverConfig={effDriver}
                                            size={14}
                                        />
                                        <span className="h-ellipsis">{modelLabel}</span>
                                        {supportedReasoning.length > 0 && effReasoning && (
                                            <span className={styles.composerEffortTag}>
                                                {formatReasoningEffortLabel(effReasoning, locale)}
                                            </span>
                                        )}
                                        <ChevronDownIcon size={11} />
                                    </button>
                                </div>
                                <div className={styles.composerBarRight}>
                                    {runningHint && (
                                        <span className={styles.processMetaHint}>
                                            {runningHint}
                                        </span>
                                    )}
                                    {text.trim().length > 0 && (
                                        <IconBtn
                                            label={t("Stash draft")}
                                            title={`${t("Stash draft")} (Ctrl+Shift+S)`}
                                            testId="composer-stash-btn"
                                            onClick={handleStashCurrent}
                                        >
                                            <ArchiveIcon size={13} />
                                        </IconBtn>
                                    )}
                                    {stashEntries.length > 0 && (
                                        <button
                                            ref={stashBtnRef}
                                            type="button"
                                            className={`${styles.composerStashBadge}${ui.openPopover === "stash" ? ` ${styles.composerPillActive}` : ""}`}
                                            aria-label={t("Prompt stash")}
                                            aria-expanded={ui.openPopover === "stash"}
                                            data-testid="composer-stash-badge"
                                            onClick={() => {
                                                const opening = ui.openPopover !== "stash";
                                                if (opening) {
                                                    setStashEntries(readPromptStash(project?.id));
                                                }
                                                patch({ openPopover: opening ? "stash" : "none" });
                                            }}
                                        >
                                            <ArchiveIcon size={12} />
                                            <span>{stashEntries.length}</span>
                                        </button>
                                    )}
                                    {isRunning && (
                                        <button
                                            type="button"
                                            className={`${styles.composerSendBtn} ${styles.composerStopBtn}`}
                                            aria-label={t("Stop active run")}
                                            title={t("Stop active run")}
                                            onClick={handleStop}
                                        >
                                            <StopIcon size={12} />
                                        </button>
                                    )}
                                    {(!isRunning || text.trim().length > 0) && (
                                        <button
                                            type="button"
                                            className={styles.composerSendBtn}
                                            disabled={!canSend}
                                            data-testid="composer-send-btn"
                                            aria-label={
                                                isRunning ? t("Steer run") : t("Send message")
                                            }
                                            title={t(
                                                isRunning
                                                    ? pref === "steer"
                                                        ? "Steer active run ({key})"
                                                        : "Queue follow-up ({key})"
                                                    : "Send message ({key})",
                                                { key: sendKey },
                                            )}
                                            onClick={() => void handleSend(false)}
                                        >
                                            <ArrowUpIcon size={15} />
                                        </button>
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </div>

                {!ui.isMobile && (
                    <div className={styles.composerBelowRow}>
                        {isLaunchpad ? (
                            <div className={styles.branchToolbar}>
                                <span className={styles.branchToolbarPill}>
                                    <MonitorIcon size={12} />
                                    <span className={styles.branchToolbarPillText}>
                                        {project?.instance || "local"}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    className={`${styles.branchToolbarPill}${ui.launchWorktree ? ` ${styles.composerPillActive}` : ""}`}
                                    onClick={() => patch({ launchWorktree: !ui.launchWorktree })}
                                >
                                    {ui.launchWorktree ? (
                                        <GitBranchIcon size={12} />
                                    ) : (
                                        <FolderIcon size={12} />
                                    )}
                                    <span>
                                        {ui.launchWorktree ? t("Worktree") : t("Local copy")}
                                    </span>
                                </button>
                            </div>
                        ) : (
                            <BranchToolbar
                                sessionId={sessionId!}
                                threadId={threadId!}
                                compact={compact}
                            />
                        )}

                        {isOwned && (
                            <button
                                ref={permBtnRef}
                                type="button"
                                className={styles.composerPermSummary}
                                aria-label={t("Permission and sandbox settings")}
                                aria-expanded={ui.openPopover === "perm"}
                                title={`${formatApprovalProfileLabel(effApproval, locale)} · ${formatExecutionModeLabel(effExecMode, "long", locale)}`}
                                data-testid="composer-perm-btn"
                                onClick={() =>
                                    patch({
                                        openPopover: ui.openPopover === "perm" ? "none" : "perm",
                                    })
                                }
                            >
                                <ShieldIcon size={12} />
                                <span>{formatApprovalProfileShortLabel(effApproval)}</span>
                            </button>
                        )}
                    </div>
                )}

                {ui.openPopover === "model" && (
                    <Suspense fallback={null}>
                        <ModelPickerPopover
                            open
                            anchorRef={ui.isMobile ? cardRef : modelBtnRef}
                            onClose={() => patch({ openPopover: "none" })}
                            driverInstanceId={effDriverId}
                            modelId={effModel}
                            reasoningEffort={effReasoning}
                            allowCrossDriver={isLaunchpad || surface === "main"}
                            onSelectModel={handleSelectModel}
                            onSelectReasoningEffort={isOwned ? handleReasoning : undefined}
                        />
                    </Suspense>
                )}

                <ComposerPermissionsPopover
                    open={ui.openPopover === "perm"}
                    anchorRef={cardRef}
                    extraRefs={[permBtnRef]}
                    onClose={() => patch({ openPopover: "none" })}
                    projectId={project?.id}
                    approvalProfile={effApproval}
                    executionMode={effExecMode}
                    supportsStrictMode={supportsStrict}
                    isRemoteWorkspace={isRemoteWorkspace}
                    onChangeApprovalProfile={handleApproval}
                    onChangeExecutionMode={handleExecMode}
                />

                <PromptStashPopover
                    open={ui.openPopover === "stash"}
                    anchorRef={stashEntries.length > 0 ? stashBtnRef : cardRef}
                    extraRefs={[stashBtnRef]}
                    entries={stashEntries}
                    canStashCurrent={text.trim().length > 0}
                    onStashCurrent={handleStashCurrent}
                    onPop={handlePopStash}
                    onInsert={handleInsertStash}
                    onDelete={handleDeleteStash}
                    onClose={() => patch({ openPopover: "none" })}
                />

                <Dialog
                    open={ui.isMobile && ui.openPopover === "mobile_sheet"}
                    title={t("Composer options")}
                    size="sm"
                    onClose={() => patch({ openPopover: "none" })}
                >
                    <div className="h-col" style={{ gap: 10 }}>
                        <div className="h-row" style={{ flexWrap: "wrap", gap: 6 }}>
                            <Btn
                                size="sm"
                                icon={<PaperclipIcon size={13} />}
                                onClick={() => {
                                    patch({ openPopover: "none" });
                                    fileInputRef.current?.click();
                                }}
                            >
                                {t("Attach file")}
                            </Btn>
                            <Btn
                                size="sm"
                                icon={
                                    <ProviderGlyph
                                        driver={effDriver?.kind}
                                        driverConfig={effDriver}
                                        size={13}
                                    />
                                }
                                onClick={() => patch({ openPopover: "model" })}
                            >
                                {modelLabel}
                            </Btn>
                        </div>
                        {isOwned && (
                            <PermissionsControls
                                compact
                                approvalProfile={effApproval}
                                executionMode={effExecMode}
                                supportsStrictMode={supportsStrict}
                                isRemoteWorkspace={isRemoteWorkspace}
                                onChangeApprovalProfile={handleApproval}
                                onChangeExecutionMode={handleExecMode}
                            />
                        )}
                        {!isLaunchpad && sessionId && threadId ? (
                            <BranchToolbar
                                sessionId={sessionId}
                                threadId={threadId}
                                compact
                                popoverPlacement="bottom"
                            />
                        ) : (
                            <Btn
                                size="sm"
                                variant={ui.launchWorktree ? "primary" : "secondary"}
                                icon={<GitBranchIcon size={13} />}
                                onClick={() => patch({ launchWorktree: !ui.launchWorktree })}
                            >
                                {ui.launchWorktree ? t("Isolated Worktree") : t("Local copy")}
                            </Btn>
                        )}
                    </div>
                </Dialog>
            </div>
        </div>
    );
}
