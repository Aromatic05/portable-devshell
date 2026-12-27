import type {
    HarnessClient,
    TerminalExecResponse,
} from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    lazy,
    Suspense,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import {
    buildThreadTree,
    extractThreadActivityFromItems,
    flattenThreadTree,
    formatDriverLabel,
    formatElapsedDuration,
    formatRelativeTime,
    formatTimeShort,
    getBackgroundStatusDotClass,
    getBackgroundStatusTagVariant,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/panels.css";
import * as Ic from "../ui/Icons.js";
import { Textarea } from "../ui/Input.js";
import { Btn, Dot, IconBtn, Tag, useAsyncAction, useDebouncedQuery } from "../ui/Primitives.js";
import { WorkspaceFilesTab } from "./WorkspaceFilesTab.js";

const LazyDiffPanel = lazy(() => import("./DiffPanel.js").then((m) => ({ default: m.DiffPanel })));
const LazyTerminalDrawer = lazy(() =>
    import("./TerminalDrawer.js").then((m) => ({ default: m.TerminalDrawer })),
);

export type WorkspacePanelKind =
    "launcher" | "browser" | "terminal" | "files" | "diff" | "devices" | "subagents" | "side-chat";
export interface WorkspaceTab {
    id: string;
    kind: WorkspacePanelKind;
}
export interface SideChatMessage {
    readonly id: string;
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly createdAt?: string;
}

export interface WorkspaceSheetProps {
    open: boolean;
    tabs: readonly WorkspaceTab[];
    activeTabId: string;
    wide: boolean;
    client: HarnessClient;
    activeThread?: C.ThreadRecord;
    activeProject?: C.ProjectRecord;
    allThreads: readonly C.ThreadRecord[];
    activeItems?: readonly C.StepItem[];
    activeTurns?: readonly C.TurnRecord[];
    drivers: readonly C.DriverStatusEntry[];
    instances: readonly C.InstanceStatusEntry[];
    controlConnected: boolean;
    diffFiles: readonly C.DiffFileRecord[];
    diffComments: readonly C.DiffCommentRecord[];
    globalSettings?: C.GlobalSettings;
    diffIgnoreWhitespace?: boolean;
    terminalWsUrl?: string;
    terminalToken?: string;
    vcsBranches?: readonly C.VcsBranchInfo[];
    compareBaseRef?: string;
    sideThreads?: readonly C.ThreadRecord[];
    requestedFilePath?: string;
    requestedFileLine?: number;
    onConsumeRequestedFile?: () => void;
    onSelectTab: (tabId: string) => void;
    onAddLauncherTab: () => void;
    onOpenPanelInActiveTab: (kind: Exclude<WorkspacePanelKind, "launcher">) => void;
    onCloseTab: (tabId: string) => void;
    onToggleWide: () => void;
    onCloseSheet: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenSpawnModal: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onToggleDiffIgnoreWhitespace?: (ignore: boolean) => void;
    onChangeCompareBaseRef?: (baseRef: string | undefined) => void;
    onRefreshDiffAndVcs: (threadId: string) => void;
    onRefreshDiff: (threadId: string) => void;
    onSendSideChat: (message: string, sideThreadId?: string) => Promise<void>;
    onCopyPath?: (path: string) => void;
    onInsertMention?: (ref: string) => void;
    onSafe: <T>(p: Promise<T>) => Promise<T | void>;
}

const PANELS: Record<WorkspacePanelKind, [string, (s: number) => ReactNode]> = {
    launcher: ["New Tab", (s) => <Ic.PlusIcon size={s} />],
    browser: ["Browser", (s) => <Ic.GlobeIcon size={s} />],
    terminal: ["Terminal", (s) => <Ic.TerminalIcon size={s} />],
    files: ["Files", (s) => <Ic.FileIcon size={s} />],
    diff: ["Diff", (s) => <Ic.FileDiffIcon size={s} />],
    devices: ["Devices", (s) => <Ic.SmartphoneIcon size={s} />],
    subagents: ["Subagents", (s) => <Ic.BotIcon size={s} />],
    "side-chat": ["Side Chat", (s) => <Ic.MessageSquareIcon size={s} />],
};
const KEYS: ReadonlyArray<[Exclude<WorkspacePanelKind, "launcher">, string]> = [
    ["browser", "B"],
    ["terminal", "T"],
    ["files", "F"],
    ["diff", "D"],
    ["devices", "M"],
    ["subagents", "A"],
    ["side-chat", "S"],
];

const EMPTY_ITEMS: readonly C.StepItem[] = [];
const EMPTY_TURNS: readonly C.TurnRecord[] = [];
const ESC_BLOCKING_OVERLAY_SEL =
    '.ui-dialog, [role="dialog"], [role="menu"], .find-bar, .popover-menu-panel, .trigger-popover, .step-edit-choice';

function SideChatTab({
    activeThread,
    activeProject,
    sideThreads,
    onSendSideChat,
    onSelectThread,
    onOpenNewThread,
}: {
    activeThread?: C.ThreadRecord;
    activeProject?: C.ProjectRecord;
    sideThreads: readonly C.ThreadRecord[];
    onSendSideChat: (message: string, sideThreadId?: string) => Promise<void>;
    onSelectThread: (id: string) => void;
    onOpenNewThread: (pid?: string) => void;
}) {
    const { t } = useI18n();
    const [selId, setSelId] = useState<string | undefined>(sideThreads[0]?.id);
    const [draft, setDraft] = useState("");
    const sendAct = useAsyncAction();
    const [msgs, setMsgs] = useState<SideChatMessage[]>([]);

    useEffect(() => {
        if (!sideThreads.length) setSelId(undefined);
        else if (!selId || !sideThreads.some((t) => t.id === selId)) setSelId(sideThreads[0]?.id);
    }, [sideThreads, selId]);
    useEffect(() => {
        setDraft("");
        sendAct.clear();
        setMsgs([]);
    }, [activeThread?.id, selId]);

    const activeSide = sideThreads.find((t) => t.id === selId);
    const submit = () => {
        const text = draft.trim();
        if (!text || sendAct.busy) return;
        setDraft("");
        setMsgs((p) => [
            ...p,
            { id: `side-u-${Date.now()}`, role: "user", text, createdAt: new Date().toISOString() },
        ]);
        void sendAct.run(() => onSendSideChat(text, activeSide?.id));
    };

    const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
        }
    };

    return (
        <div className="sidechat-panel" data-testid="sheet-sidechat-panel">
            <div className="sheet-pane-head">
                <span className="settings-subhead">{t("Side Chat")}</span>
                <Btn
                    icon={<Ic.PlusIcon size={12} />}
                    onClick={() => onOpenNewThread(activeProject?.id)}
                >
                    {t("New Session")}
                </Btn>
            </div>
            {sideThreads.length > 0 && (
                <div className="sidechat-threads-bar" role="tablist" aria-label={t("Side threads")}>
                    {sideThreads.map((st) => (
                        <button
                            key={st.id}
                            type="button"
                            role="tab"
                            aria-selected={st.id === activeSide?.id}
                            className={`sidechat-thread-chip${st.id === activeSide?.id ? " sidechat-thread-chip--active" : ""}`}
                            onClick={() => setSelId(st.id)}
                        >
                            <span className={getRunStateDotClass(st.runState)} />
                            <span className="sidechat-thread-chip-title" dir="auto">
                                {st.title}
                            </span>
                        </button>
                    ))}
                </div>
            )}
            <div className="sidechat-status-bar">
                <span className="sidechat-status-title" dir="auto">
                    {activeSide
                        ? t("Linked: {title}", { title: activeSide.title })
                        : activeThread
                          ? t("No side thread yet — send a prompt to start one.")
                          : t("Select a project session to start a side chat.")}
                </span>
                {activeSide && (
                    <Btn
                        variant="ghost"
                        title={t("Open in main view")}
                        onClick={() => onSelectThread(activeSide.id)}
                    >
                        {t("Open")}
                    </Btn>
                )}
            </div>
            <div className="sidechat-messages" aria-label={t("Side chat transcript")}>
                {!msgs.length ? (
                    <div className="sidechat-empty">
                        <Ic.MessageSquareIcon size={16} />
                        <span>
                            {t(
                                "Ask a quick side question, test an idea, or inspect code without interrupting your main thread.",
                            )}
                        </span>
                    </div>
                ) : (
                    msgs.map((m) => (
                        <div key={m.id} className={`sidechat-msg sidechat-msg--${m.role}`}>
                            {m.role !== "system" && (
                                <div className="sidechat-msg-meta">
                                    <span>{m.role === "user" ? t("You") : t("Assistant")}</span>
                                    {m.createdAt && <span>{formatTimeShort(m.createdAt)}</span>}
                                </div>
                            )}
                            <div dir="auto">{m.text}</div>
                        </div>
                    ))
                )}
            </div>
            {sendAct.error && (
                <div className="sidechat-error" role="alert">
                    {sendAct.error}
                </div>
            )}
            <div className="sidechat-composer">
                <Textarea
                    rows={3}
                    aria-label={t("Side chat message")}
                    placeholder={
                        activeSide
                            ? t("Message {title}... (Enter to send)", { title: activeSide.title })
                            : t("Ask a side question... (Enter to start side chat)")
                    }
                    disabled={sendAct.busy}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onKey}
                />
                <div className="sidechat-composer-actions">
                    <span className="sidechat-hint">{t("Shift+Enter for newline")}</span>
                    <Btn
                        variant="primary"
                        icon={<Ic.SendIcon size={11} />}
                        disabled={sendAct.busy || !draft.trim()}
                        onClick={submit}
                    >
                        {sendAct.busy ? t("Sending...") : t("Send")}
                    </Btn>
                </div>
            </div>
        </div>
    );
}

export function WorkspaceSheet(props: WorkspaceSheetProps) {
    const { t } = useI18n();
    const {
        open,
        tabs,
        activeTabId,
        wide,
        client,
        activeThread,
        activeProject,
        allThreads,
        activeItems = EMPTY_ITEMS,
        activeTurns = EMPTY_TURNS,
        drivers,
        instances,
        controlConnected,
        diffFiles,
        diffComments,
        globalSettings,
        diffIgnoreWhitespace,
        terminalWsUrl,
        terminalToken,
        vcsBranches,
        compareBaseRef,
        sideThreads,
        requestedFilePath,
        requestedFileLine,
        onConsumeRequestedFile,
        onSelectTab,
        onAddLauncherTab,
        onOpenPanelInActiveTab,
        onCloseTab,
        onToggleWide,
        onCloseSheet,
        onSelectThread,
        onOpenSpawnModal,
        onOpenNewThread,
        onToggleDiffIgnoreWhitespace,
        onChangeCompareBaseRef,
        onRefreshDiffAndVcs,
        onRefreshDiff,
        onSendSideChat,
        onCopyPath,
        onInsertMention,
        onSafe,
    } = props;

    const [nowMs, setNowMs] = useState(() => Date.now());
    const filesEscapeRef = useRef<(() => boolean) | null>(null);
    const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
    const sessionNodes = useMemo(
        () =>
            activeThread
                ? flattenThreadTree(
                      buildThreadTree(allThreads.filter((t) => t.sid === activeThread.sid)),
                  )
                : [],
        [activeThread, allThreads],
    );
    const { data: daemonSubActivityEntry } = useDebouncedQuery(
        open &&
            activeTab?.kind === "subagents" &&
            Boolean(activeThread) &&
            typeof client.getThreadActivity === "function",
        [activeThread?.id, activeItems.length, activeThread?.runState, client],
        async () => {
            const tid = activeThread!.id;
            return { threadId: tid, data: await client.getThreadActivity(tid) };
        },
        120,
    );
    const daemonSubActivity =
        activeThread && daemonSubActivityEntry?.threadId === activeThread.id
            ? daemonSubActivityEntry.data
            : undefined;
    const nativeActivity = useMemo(() => {
        const local = extractThreadActivityFromItems(activeItems, {
            turns: activeTurns,
            threadRunState: activeThread?.runState,
        });
        const byId = new Map<string, C.ThreadBackgroundItem>();
        for (const s of daemonSubActivity?.subagents ?? []) byId.set(s.id, s);
        for (const s of local.subagents) byId.set(s.id, s);
        return { ...local, subagents: [...byId.values()] };
    }, [activeItems, activeTurns, activeThread?.runState, daemonSubActivity?.subagents]);
    const hasSubagents =
        sessionNodes.some((n) => Boolean(n.thread.parentThreadId)) ||
        nativeActivity.subagents.length > 0;
    const hasRunning = sessionNodes.some((n) => isThreadActiveRunState(n.thread.runState));
    const effSideThreads = useMemo(
        () =>
            sideThreads ??
            (activeThread
                ? allThreads.filter(
                      (t) =>
                          t.projectId === activeThread.projectId &&
                          t.id !== activeThread.id &&
                          !t.parentThreadId &&
                          t.lifecycle === "alive",
                  )
                : []),
        [sideThreads, activeThread, allThreads],
    );

    useEffect(() => {
        if (!open || activeTab?.kind !== "subagents" || !hasRunning) return undefined;
        setNowMs(Date.now());
        const id = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(id);
    }, [open, activeTab?.kind, hasRunning]);

    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (
                e.defaultPrevented ||
                e.isComposing ||
                e.keyCode === 229 ||
                e.metaKey ||
                e.ctrlKey ||
                e.altKey
            )
                return;
            const target =
                e.target instanceof HTMLElement
                    ? e.target
                    : document.activeElement instanceof HTMLElement
                      ? document.activeElement
                      : null;
            const inTerminal = Boolean(
                target?.closest(".terminal-drawer, .terminal-embedded, .xterm"),
            );
            const isEditable = Boolean(
                target &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable),
            );
            if (e.key === "Escape") {
                if (inTerminal) return;
                const isFilesFindInput = Boolean(target?.closest(".fv-find-bar"));
                if (isEditable && !isFilesFindInput) return;
                if (document.querySelector(ESC_BLOCKING_OVERLAY_SEL)) return;
                if (activeTab?.kind === "files" && filesEscapeRef.current?.()) {
                    e.preventDefault();
                    return;
                }
                e.preventDefault();
                onCloseSheet();
            } else if (activeTab?.kind === "launcher") {
                if (isEditable || inTerminal) return;
                const hit = KEYS.find(([, k]) => k === e.key.toUpperCase());
                if (hit) {
                    e.preventDefault();
                    onOpenPanelInActiveTab(hit[0]);
                }
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, activeTab?.kind, onCloseSheet, onOpenPanelInActiveTab]);

    if (!open || !activeTab) return null;
    const driverById = new Map(drivers.map((d) => [d.config.id, d]));
    const runTermCmd = (tid: string, cmd: string): Promise<TerminalExecResponse> =>
        client.runTerminalCommand(tid, cmd);

    const renderTabPill = (tab: WorkspaceTab) => {
        const [rawLabel, iconFn] = PANELS[tab.kind];
        const label = t(rawLabel);
        const active = tab.id === activeTab.id;
        return (
            <div
                key={tab.id}
                className={`sheet-tab-pill${active ? " sheet-tab-pill--active" : ""}`}
            >
                <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="sheet-tab-select"
                    onClick={() => onSelectTab(tab.id)}
                >
                    {iconFn(12)}
                    <span>{label}</span>
                </button>
                <button
                    type="button"
                    className="sheet-tab-close"
                    aria-label={`Close ${label} tab`}
                    onClick={() => onCloseTab(tab.id)}
                >
                    <Ic.XIcon size={11} />
                </button>
            </div>
        );
    };

    const renderLauncher = () => (
        <div className="sheet-launcher" data-testid="sheet-open-panel">
            <h3 className="sheet-launcher-title">{t("Open Panel")}</h3>
            <div className="sheet-launcher-list">
                {KEYS.map(([kind, key]) => {
                    const [label, iconFn] = PANELS[kind];
                    return (
                        <button
                            key={kind}
                            type="button"
                            className={`sheet-launcher-item${kind === "subagents" && !hasSubagents ? " sheet-launcher-item--muted" : ""}`}
                            onClick={() => onOpenPanelInActiveTab(kind)}
                        >
                            <span className="sheet-launcher-item-left">
                                {iconFn(15)}
                                <span>{t(label)}</span>
                            </span>
                            <kbd className="kbd">{key}</kbd>
                        </button>
                    );
                })}
            </div>
        </div>
    );

    const renderSubagentRow = ({
        thread: th,
        depth,
    }: {
        thread: C.ThreadRecord;
        depth: number;
    }) => {
        const running = isThreadActiveRunState(th.runState);
        const drv = driverById.get(th.driverInstanceId);
        const modelLabel = th.model ?? drv?.config.model;
        const actIso = th.lastActivity ?? th.updatedAt;
        const rel = formatRelativeTime(actIso, nowMs);
        const elapsed = running
            ? formatElapsedDuration(Math.max(0, nowMs - Date.parse(th.updatedAt || th.createdAt)), {
                  live: true,
              })
            : undefined;
        return (
            <div
                key={th.id}
                className={`context-subagent-row context-subagent-row--rich${th.id === activeThread?.id ? " context-subagent-row--active" : ""}`}
                style={{ paddingLeft: 8 + depth * 14 }}
            >
                <button
                    type="button"
                    className="context-subagent-btn context-subagent-btn--rich"
                    dir="ltr"
                    onClick={() => onSelectThread(th.id)}
                >
                    <div className="context-subagent-top">
                        <span className={getRunStateDotClass(th.runState)} />
                        <Ic.ProviderGlyph
                            driver={th.driverKind}
                            hint={drv ? `${drv.config.name} ${drv.config.command ?? ""}` : ""}
                            size={13}
                        />
                        <span className="context-subagent-path mono">{th.path}</span>
                        {rel && (
                            <span
                                className="context-subagent-time tabular-nums"
                                title={formatTimeShort(actIso)}
                            >
                                {rel}
                            </span>
                        )}
                    </div>
                    <div className="context-subagent-meta">
                        <Tag mono>
                            {formatDriverLabel(th.driverKind)}
                            {modelLabel ? ` · ${modelLabel}` : ""}
                        </Tag>
                        {elapsed && (
                            <Tag variant="blue" mono>
                                <span className="context-subagent-elapsed tabular-nums">
                                    <Ic.ClockIcon size={10} />
                                    {elapsed}
                                </span>
                            </Tag>
                        )}
                        {th.pendingApprovalCount > 0 && (
                            <Tag variant="amber" mono>
                                <span className="context-subagent-approval tabular-nums">
                                    <Ic.ShieldAlertIcon size={10} />
                                    {t(
                                        th.pendingApprovalCount === 1
                                            ? "{count} approval"
                                            : "{count} approvals",
                                        {
                                            count: th.pendingApprovalCount,
                                        },
                                    )}
                                </span>
                            </Tag>
                        )}
                    </div>
                </button>
                <div className="context-subagent-actions">
                    {running && (
                        <IconBtn
                            label={`Interrupt ${th.path}`}
                            onClick={() => void onSafe(client.abortThread(th.id))}
                        >
                            <Ic.StopIcon size={11} />
                        </IconBtn>
                    )}
                    {th.lifecycle === "alive" && th.parentThreadId && (
                        <IconBtn
                            label={`Terminate ${th.path}`}
                            onClick={() =>
                                void onSafe(client.terminateThread(th.id, "Terminated from WebUI"))
                            }
                        >
                            <Ic.TrashIcon size={12} />
                        </IconBtn>
                    )}
                </div>
            </div>
        );
    };

    const renderSubagents = () => (
        <div className="sheet-pane-scroll" data-testid="sheet-subagents-panel">
            <div className="sheet-pane-head">
                <span className="settings-subhead">
                    {t("Session Tree ({count})", { count: sessionNodes.length })}
                </span>
                <Btn
                    icon={<Ic.PlusIcon size={12} />}
                    disabled={!activeThread}
                    onClick={onOpenSpawnModal}
                >
                    {t("Spawn Subagent")}
                </Btn>
            </div>
            {!sessionNodes.length && !nativeActivity.subagents.length ? (
                <div className="empty-panel-state">
                    <Ic.BotIcon size={16} />
                    <span>{t("Select a session to view its subagent tree.")}</span>
                </div>
            ) : (
                <>
                    {sessionNodes.length > 0 && (
                        <div className="context-subagent-list">
                            {sessionNodes.map(renderSubagentRow)}
                        </div>
                    )}
                    {nativeActivity.subagents.length > 0 && (
                        <div className="context-subagent-list" data-testid="sheet-native-subagents">
                            <div className="sheet-pane-head" style={{ marginTop: 8 }}>
                                <span className="settings-subhead">
                                    {t("Native Subagents")} ({nativeActivity.subagents.length})
                                </span>
                            </div>
                            {nativeActivity.subagents.map((sub) => {
                                const shortId = sub.conversationId
                                    ? sub.conversationId.length > 12
                                        ? sub.conversationId.slice(0, 8)
                                        : sub.conversationId
                                    : undefined;
                                return (
                                    <div
                                        key={sub.id}
                                        className="context-subagent-row context-subagent-row--rich"
                                        data-testid="sheet-native-subagent-row"
                                    >
                                        <div className="context-subagent-btn context-subagent-btn--rich">
                                            <div className="context-subagent-top">
                                                <span
                                                    className={getBackgroundStatusDotClass(
                                                        sub.status,
                                                    )}
                                                />
                                                <Ic.BotIcon size={13} />
                                                <span
                                                    className="context-subagent-path"
                                                    title={sub.label}
                                                >
                                                    {sub.label}
                                                </span>
                                                <Tag
                                                    variant={getBackgroundStatusTagVariant(
                                                        sub.status,
                                                    )}
                                                    mono
                                                >
                                                    {sub.status}
                                                </Tag>
                                            </div>
                                            <div className="context-subagent-meta">
                                                <Tag mono>{sub.detail ?? "subagent"}</Tag>
                                                {shortId && (
                                                    <Tag mono>
                                                        <span title={sub.conversationId}>
                                                            {shortId}
                                                        </span>
                                                    </Tag>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </>
            )}
        </div>
    );

    const renderDevices = () => (
        <div className="sheet-pane-scroll" data-testid="sheet-devices-panel">
            <div className="sheet-pane-head">
                <span className="settings-subhead">{t("DevShell Control IPC")}</span>
                <Tag variant={controlConnected ? "emerald" : "amber"}>
                    {controlConnected ? t("Connected") : t("Standalone")}
                </Tag>
            </div>
            <div className="settings-list">
                {!instances.length ? (
                    <div className="sheet-muted-note">
                        {t("No DevShell worker instances reported.")}
                    </div>
                ) : (
                    instances.map((i) => (
                        <div key={i.name} className="settings-card">
                            <div className="settings-card-row">
                                <div className="settings-card-left">
                                    <Dot status={i.ready ? "completed" : "failed"} />
                                    <span className="settings-card-name mono">{i.name}</span>
                                    {i.kind && <Tag mono>{i.kind}</Tag>}
                                </div>
                                <Tag variant={i.ready ? "emerald" : "rose"}>
                                    {i.ready ? t("Ready") : t("Offline")}
                                </Tag>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </div>
    );

    const renderBrowser = () => (
        <div className="sheet-pane-scroll" data-testid="sheet-browser-panel">
            <div className="settings-card">
                <div className="settings-card-row">
                    <div className="settings-card-left">
                        <Ic.GlobeIcon size={15} />
                        <span className="settings-card-name">{t("DevShell Browser Bridge")}</span>
                    </div>
                    <Tag variant={controlConnected ? "emerald" : "neutral"}>
                        {controlConnected ? t("Available") : t("Local")}
                    </Tag>
                </div>
                <p className="sheet-muted-note" style={{ marginTop: 8 }}>
                    Attach browser previews or inspect live dev servers exposed by your active
                    DevShell workspace instance (
                    <code className="mono">{activeThread?.target.instance ?? "local"}</code>).
                </p>
                {activeThread && (
                    <div style={{ marginTop: 8 }}>
                        <Btn
                            icon={<Ic.RefreshIcon size={12} />}
                            onClick={() => onRefreshDiff(activeThread.id)}
                        >
                            {t("Sync Workspace State")}
                        </Btn>
                    </div>
                )}
            </div>
        </div>
    );

    const renderBody = () => {
        switch (activeTab.kind) {
            case "launcher":
                return renderLauncher();
            case "subagents":
                return renderSubagents();
            case "devices":
                return renderDevices();
            case "browser":
                return renderBrowser();
            case "files":
                return (
                    <WorkspaceFilesTab
                        threadId={activeThread?.id}
                        client={client}
                        diffFiles={diffFiles}
                        requestedFilePath={requestedFilePath}
                        requestedFileLine={requestedFileLine}
                        onConsume={onConsumeRequestedFile}
                        onCopyPath={onCopyPath}
                        onInsertMention={onInsertMention}
                        escapeHandlerRef={filesEscapeRef}
                    />
                );
            case "side-chat":
                return (
                    <SideChatTab
                        activeThread={activeThread}
                        activeProject={activeProject}
                        sideThreads={effSideThreads}
                        onSendSideChat={onSendSideChat}
                        onSelectThread={onSelectThread}
                        onOpenNewThread={onOpenNewThread}
                    />
                );
            case "terminal":
                return (
                    <Suspense fallback={null}>
                        <LazyTerminalDrawer
                            open
                            embedded
                            activeThread={activeThread}
                            scripts={activeProject?.scripts}
                            onRunCommand={runTermCmd}
                            onClose={onCloseSheet}
                            terminalWsUrl={terminalWsUrl}
                            terminalToken={terminalToken}
                        />
                    </Suspense>
                );
            case "diff":
                return (
                    <div className="sheet-pane-scroll">
                        <Suspense fallback={null}>
                            <LazyDiffPanel
                                threadId={activeThread?.id}
                                executionMode={
                                    activeThread?.executionMode ??
                                    globalSettings?.defaultExecutionMode
                                }
                                client={client}
                                files={diffFiles}
                                comments={diffComments}
                                vcsBranches={vcsBranches}
                                compareBaseRef={compareBaseRef}
                                globalSettings={globalSettings}
                                diffIgnoreWhitespace={diffIgnoreWhitespace}
                                onChangeCompareBaseRef={onChangeCompareBaseRef}
                                onToggleDiffIgnoreWhitespace={onToggleDiffIgnoreWhitespace}
                                onRefreshDiff={onRefreshDiff}
                                onRefreshDiffAndVcs={onRefreshDiffAndVcs}
                                onSafe={onSafe}
                            />
                        </Suspense>
                    </div>
                );
        }
    };

    return (
        <>
            <div
                className="drawer-backdrop drawer-backdrop--context"
                role="presentation"
                data-testid="sheet-backdrop"
                onClick={onCloseSheet}
            />
            <aside
                className={`workspace-sheet${wide ? " workspace-sheet--wide" : ""}`}
                aria-label={t("Workspace sheet")}
                data-testid="workspace-sheet"
            >
                <div className="sheet-topbar">
                    <div
                        className="sheet-tabs-strip"
                        role="tablist"
                        aria-label={t("Workspace tabs")}
                    >
                        <button
                            type="button"
                            className="sheet-add-tab-btn"
                            aria-label={t("Open new panel tab")}
                            title={t("New tab")}
                            onClick={onAddLauncherTab}
                        >
                            <Ic.PlusIcon size={14} />
                        </button>
                        {tabs.map(renderTabPill)}
                    </div>
                    <div className="sheet-topbar-actions">
                        <IconBtn
                            label={wide ? t("Restore sheet width") : t("Expand sheet width")}
                            onClick={onToggleWide}
                        >
                            <Ic.MaximizeIcon size={13} />
                        </IconBtn>
                        <IconBtn label={t("Close workspace sheet")} onClick={onCloseSheet}>
                            <Ic.XIcon size={14} />
                        </IconBtn>
                    </div>
                </div>
                <div className="sheet-body">{renderBody()}</div>
            </aside>
        </>
    );
}
