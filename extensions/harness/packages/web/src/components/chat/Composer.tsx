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
    useHarness,
    useHarnessState,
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
import styles from "../../styles/Chat.module.css";
import { Dialog } from "../ui/Dialog.js";
import {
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
    RotateCcwIcon,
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
import { ModelPickerPopover } from "./ModelPickerPopover.js";

export interface ComposerProps {
    readonly mode?: "thread" | "launchpad";
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly surface?: "main" | "sidechat" | "subagent";
    readonly compact?: boolean;
    readonly launchpadProjectId?: string;
    readonly onCreateThread?: () => Promise<string | undefined>;
    readonly customPlaceholder?: string;
}

interface ComposerUiState {
    readonly openPopover: "none" | "model" | "perm" | "mobile_sheet";
    readonly triggerDismissed: boolean;
    readonly triggerIdx: number;
    readonly fileHits: readonly WorkspaceFileEntry[];
    readonly fileLoading: boolean;
    readonly dragOver: boolean;
    readonly sending: boolean;
    readonly isMobile: boolean;
    readonly stash?: string;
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

const SLASH_DESC_ZH: Readonly<Record<string, string>> = {
    model: "切换模型、提供方与思考强度",
    approval: "设置工具审批策略",
    mode: "设置 DevShell 工具执行模式",
    clear: "清空当前对话历史或草稿",
    fork: "从当前对话分叉为新分支会话",
    compact: "压缩当前对话历史以释放上下文窗口",
    handoff: "将上下文交接到新会话或其他模型",
    side: "在侧边对话中快速提问",
    btw: "在不打断主对话的情况下顺带提问",
    settle: "标记当前会话已搞定或重新打开",
    snooze: "稍后提醒当前会话",
    title: "重命名或自动重新生成会话标题",
    diff: "打开 Diff 面板查看工作区变更",
    files: "打开工作区文件浏览器",
    terminal: "打开工作区终端",
    subagents: "打开子代理面板",
    memory: "浏览和管理持久化 Harness 记忆",
    rollback: "回滚对话到历史检查点",
    usage: "查看提供方配额与 Token 用量限制",
    bots: "管理机器人会话与消息通道",
    settings: "打开 Harness 设置",
    help: "查看命令与快捷键",
    driver: "切换或取消跨提供方交接",
    new: "在当前项目开启新会话",
    sessions: "打开会话切换器",
    reasoning: "设置模型思考强度",
    sidechat: "打开或切换侧边对话",
    approvals: "查看跨会话待审批操作",
    abort: "中止当前正在运行的回复",
    steer: "立即插话引导当前运行",
};
const WEB_SLASH_ORDER = Object.keys(SLASH_DESC_ZH).slice(0, 22);
const WEB_SLASH_SET = new Set(WEB_SLASH_ORDER);
const LAUNCHPAD_SLASH = new Set([
    "model",
    "approval",
    "mode",
    "memory",
    "usage",
    "bots",
    "settings",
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
    "sidechat",
    "settings",
    "settle",
    "bots",
    "approvals",
    "usage",
    "help",
    "memory",
]);
const SLASH_SHEET = {
    diff: "diff",
    files: "files",
    terminal: "terminal",
    subagents: "subagents",
} as const;
const SLASH_OVERLAY = {
    approvals: "inbox",
    usage: "session_details",
    help: "shortcuts",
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
    customPlaceholder,
}: ComposerProps) {
    const { client, endpoint, notify, openSettings, openNewThread } = useHarness();
    const state = useHarnessState();
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const modelBtnRef = useRef<HTMLButtonElement | null>(null);
    const permBtnRef = useRef<HTMLButtonElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const caretRef = useRef(0);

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

    const isCreateOnSend = Boolean(!threadId && onCreateThread);
    const isLaunchpad = mode === "launchpad" || (!isCreateOnSend && (!sessionId || !threadId));
    const usesLocalDraft = isLaunchpad || isCreateOnSend;
    const session = !isLaunchpad && sessionId ? state.server.sessions[sessionId] : undefined;
    const thread = !usesLocalDraft && threadId ? state.server.threads[threadId] : undefined;
    const project = isLaunchpad
        ? launchpadProjectId
            ? state.server.projects[launchpadProjectId]
            : undefined
        : session
          ? state.server.projects[session.projectId]
          : undefined;

    const draft = !usesLocalDraft && threadId ? selectThreadDraft(state, threadId) : undefined;
    const text = usesLocalDraft ? ui.launchText : (draft?.text ?? "");

    const setText = useCallback(
        (next: string) => {
            if (usesLocalDraft) setUi((p) => ({ ...p, launchText: next, triggerDismissed: false }));
            else if (threadId) {
                client.setDraftText(threadId, next);
                setUi((p) => (p.triggerDismissed ? { ...p, triggerDismissed: false } : p));
            }
        },
        [client, usesLocalDraft, threadId],
    );

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const mq = window.matchMedia("(max-width: 768px)");
        const onChange = () => patch({ isMobile: mq.matches });
        mq.addEventListener("change", onChange);
        return () => mq.removeEventListener("change", onChange);
    }, []);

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
            launchWorktree: Boolean(
                project?.worktreePolicy?.enabledByDefault ?? state.server.settings.defaultWorktree,
            ),
        });
    }, [isLaunchpad, launchpadProjectId, project, state.server.settings.defaultWorktree]);

    const enabledDrivers = useMemo(
        () => Object.values(state.server.drivers).filter((d) => d.enabled),
        [state.server.drivers],
    );
    const defaultDriver = useMemo(
        () =>
            (state.server.settings.defaultDriverInstanceId
                ? state.server.drivers[state.server.settings.defaultDriverInstanceId]
                : undefined) ?? pickBestDefaultDriver(enabledDrivers),
        [enabledDrivers, state.server.drivers, state.server.settings.defaultDriverInstanceId],
    );

    const pendingSwitch = surface === "main" ? session?.pendingSwitch : undefined;
    const effDriverId = isLaunchpad
        ? (ui.launchDriverId ?? project?.defaults?.driverInstanceId ?? defaultDriver?.id ?? "")
        : (pendingSwitch?.targetDriverInstanceId ??
          thread?.driverInstanceId ??
          defaultDriver?.id ??
          "");
    const effDriver = effDriverId ? state.server.drivers[effDriverId] : defaultDriver;
    const effModel = isLaunchpad
        ? (ui.launchModel ??
          project?.defaults?.model ??
          effDriver?.defaultModel ??
          collectDriverModels(effDriver)[0]?.id ??
          "")
        : (pendingSwitch?.targetModel ??
          thread?.model ??
          effDriver?.defaultModel ??
          collectDriverModels(effDriver)[0]?.id ??
          "");

    const isOwned = isLaunchpad || thread?.backing.kind === "owned";
    const isProjectedReadOnly = Boolean(
        !isLaunchpad &&
        thread?.backing.kind === "projected" &&
        !thread.backing.capabilities.canInteract,
    );
    const canInterruptProjected = Boolean(
        !isLaunchpad &&
        thread?.backing.kind === "projected" &&
        thread.backing.capabilities.canInterrupt,
    );
    const isRunning = !isLaunchpad && thread?.status === "running";

    const effApproval: ApprovalProfile = isLaunchpad
        ? (ui.launchApproval ??
          project?.defaults?.approvalProfile ??
          state.server.settings.defaultApprovalProfile)
        : thread?.backing.kind === "owned"
          ? (thread.backing.approvalProfile ?? state.server.settings.defaultApprovalProfile)
          : state.server.settings.defaultApprovalProfile;
    const effExecMode: ExecutionMode = isLaunchpad
        ? (ui.launchExecMode ??
          project?.defaults?.executionMode ??
          state.server.settings.defaultExecutionMode)
        : thread?.backing.kind === "owned"
          ? thread.backing.executionMode
          : state.server.settings.defaultExecutionMode;
    const effReasoning = isLaunchpad
        ? (ui.launchReasoning ??
          project?.defaults?.reasoningEffort ??
          effDriver?.defaultReasoningEffort ??
          state.server.settings.defaultReasoningEffort)
        : (thread?.reasoningEffort ?? effDriver?.defaultReasoningEffort);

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

    const queuedTurns = useMemo(
        () =>
            !isLaunchpad && threadId
                ? (state.server.turnsByThread[threadId] ?? []).filter((tr) => tr.state === "queued")
                : [],
        [isLaunchpad, state.server.turnsByThread, threadId],
    );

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
        const q = trigger.query.trim().toLowerCase();
        return filterSlashCommands(
            `${trigger.kind}${trigger.query}`,
            "web",
            state.server.skills,
            trigger.kind,
        )
            .filter((c) => {
                if (c.kind !== "builtin") return true;
                if (isLaunchpad) return LAUNCHPAD_SLASH.has(c.name);
                return q.length > 0 || WEB_SLASH_SET.has(c.name);
            })
            .sort((a, b) => {
                if (a.kind !== b.kind) return a.kind === "builtin" ? -1 : 1;
                if (a.kind !== "builtin") return 0;
                const ia = WEB_SLASH_ORDER.indexOf(a.name);
                const ib = WEB_SLASH_ORDER.indexOf(b.name);
                return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
            })
            .map((c) => {
                const sk =
                    c.kind === "skill"
                        ? state.server.skills.find(
                              (s) => s.name === c.name || `skill:${s.name}` === c.name,
                          )
                        : undefined;
                const description =
                    c.kind === "builtin" && locale === "zh"
                        ? (SLASH_DESC_ZH[c.name] ?? t(c.description))
                        : c.description;
                return {
                    id: `${c.kind}:${c.command}`,
                    kind: trigger.kind,
                    name: c.command,
                    description,
                    insertText: `${c.command} `,
                    sourceBadge: sk ? skillBadge(sk.source) : "Harness",
                    ...(sk?.argumentHint ? { argumentHint: sk.argumentHint } : {}),
                    immediateCommand:
                        c.kind === "builtin" && IMMEDIATE_SLASH.has(c.name) && !isLaunchpad,
                };
            });
    }, [isLaunchpad, locale, state.server.skills, t, trigger, ui.fileHits]);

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
        if (!sessionId || !threadId || !thread) return;
        if (drvId !== thread.driverInstanceId) {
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
            void runAction(() => client.threads.setConfig({ threadId, model: mId }));
        }
    };

    const handleReasoning = (effort: ReasoningEffort) => {
        if (isLaunchpad) patch({ launchReasoning: effort });
        else if (threadId && isOwned)
            void runAction(() =>
                client.threads.setConfig({ threadId, reasoningEffort: effort }),
            );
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
        if (isLaunchpad || !sessionId || !threadId) return false;
        const parsed = parseSlashCommand(raw, "web");
        if (!parsed?.spec) return false;
        const { name: cmd } = parsed.spec;
        const args = parsed.rawArgs;
        client.setDraftText(threadId, "");
        if (cmd in SLASH_SHEET)
            return (
                client.openSheetPanel(sessionId, SLASH_SHEET[cmd as keyof typeof SLASH_SHEET]),
                true
            );
        if (cmd in SLASH_OVERLAY)
            return (client.setOverlay(SLASH_OVERLAY[cmd as keyof typeof SLASH_OVERLAY]), true);
        if (cmd === "settings") return (openSettings("general"), true);
        if (cmd === "memory") return (openSettings("memory"), true);
        if (cmd === "bots") return (client.navigate({ view: "bots" }), true);
        if (cmd === "compact")
            return (
                void runAction(() => client.threads.compact({ threadId }), t("Context compacted")),
                true
            );
        if (cmd === "abort")
            return (void runAction(() => client.threads.abort({ threadId })), true);
        if (cmd === "clear")
            return (void runAction(() => client.threads.clear({ threadId })), true);
        if (cmd === "settle")
            return (void runAction(() => client.sessions.settle({ sessionId })), true);
        if (cmd === "new")
            return (
                openNewThread({
                    mode: "session",
                    ...(project?.id ? { projectId: project.id } : {}),
                }),
                true
            );
        if (cmd === "model") {
            if (!args) patch({ openPopover: "model" });
            else {
                const c = args.indexOf(":");
                handleSelectModel(
                    c > 0 ? args.slice(0, c) : effDriverId,
                    c > 0 ? args.slice(c + 1) : args,
                );
            }
            return true;
        }
        if (cmd === "driver") {
            if (args === "cancel")
                void runAction(() => client.sessions.cancelPendingSwitch({ sessionId }));
            else {
                const hit = Object.values(state.server.drivers).find(
                    (d) => d.id === args || d.name.toLowerCase() === args.toLowerCase(),
                );
                if (hit) handleSelectModel(hit.id, hit.defaultModel ?? "");
            }
            return true;
        }
        if (
            cmd === "mode" &&
            (args === "devshell-strict" || args === "local-hybrid" || args === "local-only")
        )
            return (handleExecMode(args), true);
        if (
            cmd === "approval" &&
            (args === "auto" || args === "workspace-auto" || args === "plan" || args === "ask")
        )
            return (handleApproval(args), true);
        if (
            cmd === "reasoning" &&
            (args === "low" ||
                args === "medium" ||
                args === "high" ||
                args === "xhigh" ||
                args === "max")
        )
            return (handleReasoning(args), true);
        if (cmd === "title") {
            void runAction(() =>
                args
                    ? client.sessions.update({ sessionId, title: args, titleLocked: true })
                    : client.sessions.regenerateTitle({ sessionId }),
            );
            return true;
        }
        if (cmd === "steer" && args)
            return (
                void runAction(() =>
                    client.threads.send({ threadId, prompt: args, mode: "steer" }),
                ),
                true
            );
        if (cmd === "fork") {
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
            return true;
        }
        if (cmd === "side" || cmd === "btw" || cmd === "sidechat") {
            client.openSheetPanel(sessionId, "side-chat");
            if (args) {
                void runAction(async () => {
                    const created = await client.sessions.createSideChat({ sessionId });
                    client.setSheetState(sessionId, { selectedSideChatId: created.id });
                    await client.threads.send({ threadId: created.id, prompt: args });
                });
            }
            return true;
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
        setText(next);
        patch({ triggerDismissed: true, triggerIdx: 0 });
        window.requestAnimationFrame(() => {
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(pos, pos);
        });
    };

    const canSend = usesLocalDraft
        ? (ui.launchText.trim().length > 0 || ui.launchAttachments.length > 0) &&
          !ui.sending &&
          ui.launchUploadingCount === 0
        : Boolean(draft && selectDraftCanSend(draft)) && !ui.sending;

    const handleSend = async (altMode = false) => {
        if (!canSend) return;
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

        const pref = state.server.settings.followUpBehavior ?? "steer";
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
        const sc = state.server.settings.sendShortcut ?? "enter";
        const mod = e.metaKey || e.ctrlKey;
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
    const pref = state.server.settings.followUpBehavior ?? "steer";
    const sendKey = (state.server.settings.sendShortcut ?? "enter") === "mod-enter" ? "⌘↵" : "↵";
    const altKey = (state.server.settings.sendShortcut ?? "enter") === "mod-enter" ? "⌥⌘↵" : "⌥↵";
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
                        <div className={styles.composerContextStrip}>
                            <span className="h-row h-grow">
                                <QuoteIcon size={12} />
                                <span className="h-ellipsis">{draft.quote.text}</span>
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
                                    {!isLaunchpad &&
                                        ((text.trim().length > 0 && !text.trim().startsWith("/")) ||
                                            ui.stash) && (
                                            <IconBtn
                                                label={t(
                                                    ui.stash
                                                        ? text.trim()
                                                            ? "Swap with stashed draft"
                                                            : "Restore stashed draft"
                                                        : "Stash draft",
                                                )}
                                                onClick={() => {
                                                    const prev = ui.stash;
                                                    patch({
                                                        stash: text.trim() ? text : undefined,
                                                    });
                                                    setText(prev ?? "");
                                                }}
                                            >
                                                <RotateCcwIcon size={12} />
                                            </IconBtn>
                                        )}
                                    <button
                                        ref={modelBtnRef}
                                        type="button"
                                        className={`${styles.composerModelPill}${pendingSwitch ? ` ${styles.composerPillActive}` : ""}`}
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

                <ModelPickerPopover
                    open={ui.openPopover === "model"}
                    anchorRef={ui.isMobile ? cardRef : modelBtnRef}
                    onClose={() => patch({ openPopover: "none" })}
                    driverInstanceId={effDriverId}
                    modelId={effModel}
                    reasoningEffort={effReasoning}
                    allowCrossDriver={isLaunchpad || surface === "main"}
                    onSelectModel={handleSelectModel}
                    onSelectReasoningEffort={isOwned ? handleReasoning : undefined}
                />

                <ComposerPermissionsPopover
                    open={ui.openPopover === "perm"}
                    anchorRef={cardRef}
                    extraRefs={[permBtnRef]}
                    onClose={() => patch({ openPopover: "none" })}
                    approvalProfile={effApproval}
                    executionMode={effExecMode}
                    supportsStrictMode={supportsStrict}
                    isRemoteWorkspace={isRemoteWorkspace}
                    onChangeApprovalProfile={handleApproval}
                    onChangeExecutionMode={handleExecMode}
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
