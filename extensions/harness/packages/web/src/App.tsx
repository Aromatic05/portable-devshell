import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    AttachmentRecord,
    DriverInstanceConfig,
    ExecutionMode,
    InteractMode,
    JsonValue,
    MemoryScope,
    ProjectScriptRecord,
    ReasoningEffort,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";
import { ChatView } from "./components/chat/ChatView.js";
import type { ResolveApprovalPayload } from "./components/chat/ComposerBanner.js";
import {
    WorkspaceSheet,
    type WorkspacePanelKind,
    type WorkspaceTab,
} from "./components/inspector/WorkspaceSheet.js";
import { CommandPalette } from "./components/modals/CommandPalette.js";
import { NewProjectModal } from "./components/modals/NewProjectModal.js";
import { NewThreadModal } from "./components/modals/NewThreadModal.js";
import type {
    ProjectSettingsSubTab,
    ProjectUpdatePayload,
    ScheduleUpsertPayload,
} from "./components/modals/ProjectSettingsEditor.js";
import { ProjectSettingsModal } from "./components/modals/ProjectSettingsModal.js";
import { SettingsModal, type SettingsTabId } from "./components/modals/SettingsModal.js";
import { SpawnChildModal } from "./components/modals/SpawnChildModal.js";
import { Sidebar } from "./components/sidebar/Sidebar.js";
import { Button } from "./components/ui/Button.js";
import { XIcon } from "./components/ui/Icons.js";
import { RenderErrorBoundary } from "./components/ui/RenderErrorBoundary.js";
import { useHarnessClient } from "./hooks/useHarnessClient.js";
import { useStableCallback } from "./hooks/useStableCallback.js";
import { loadPinnedThreadIds, savePinnedThreadIds } from "./lib/drafts.js";
import { setStoredToken } from "./lib/endpoint.js";
import { extractDiffFilesFromItems } from "./lib/format.js";
import { applyTheme, getStoredTheme, type ThemeMode } from "./lib/theme.js";

export interface AppProps {
    client?: HarnessClient;
}

function extractCreatedThreadId(result: JsonValue): string | undefined {
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
        return undefined;
    }
    if (typeof result.threadId === "string" && result.threadId.length > 0) {
        return result.threadId;
    }
    if (typeof result.id === "string" && result.id.length > 0) {
        return result.id;
    }
    const nested = result.thread;
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
        if (typeof nested.id === "string" && nested.id.length > 0) {
            return nested.id;
        }
    }
    return undefined;
}

function copyTextToClipboard(text: string): void {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
        void navigator.clipboard.writeText(text).catch(() => undefined);
    }
}

let tabSeq = 1;
function createWorkspaceTab(kind: WorkspacePanelKind): WorkspaceTab {
    tabSeq += 1;
    return { id: `tab-${tabSeq}`, kind };
}

function HarnessWorkspace({ client: injectedClient }: AppProps) {
    const { client, state } = useHarnessClient(injectedClient);

    const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme());
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [showLaunchpad, setShowLaunchpad] = useState(false);

    // 3 Independent Spatial Surfaces: ≡ Details / ▭ Terminal / ◫ Workspace Sheet
    const [detailsOpen, setDetailsOpen] = useState<boolean>(() =>
        typeof window !== "undefined" ? window.innerWidth > 1180 : true,
    );
    const [terminalOpen, setTerminalOpen] = useState(false);
    const [pendingScriptCommand, setPendingScriptCommand] = useState<string | undefined>(undefined);

    const [sheetOpen, setSheetOpen] = useState(false);
    const [sheetWide, setSheetWide] = useState(false);
    const [sheetTabs, setSheetTabs] = useState<WorkspaceTab[]>(() => [
        createWorkspaceTab("launcher"),
    ]);
    const [activeSheetTabId, setActiveSheetTabId] = useState<string>(() => sheetTabs[0].id);

    const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedThreadIds());
    const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
    const [projectSettingsTarget, setProjectSettingsTarget] = useState<
        { projectId: string; subTab: ProjectSettingsSubTab } | undefined
    >(undefined);
    const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
    const [findOpen, setFindOpen] = useState(false);

    const [newProjectOpen, setNewProjectOpen] = useState(false);
    const [newThreadOpen, setNewThreadOpen] = useState(false);
    const [newThreadProjectId, setNewThreadProjectId] = useState<string | undefined>(undefined);
    const [spawnParentThread, setSpawnParentThread] = useState<ThreadRecord | undefined>(undefined);

    const [errorToast, setErrorToast] = useState<string | undefined>(undefined);

    const projects = useMemo(() => Object.values(state.projects), [state.projects]);
    const threads = useMemo(() => Object.values(state.threads), [state.threads]);
    const memories = useMemo(() => Object.values(state.memories), [state.memories]);
    const schedules = useMemo(() => Object.values(state.schedules), [state.schedules]);
    const pendingApprovals = useMemo(
        () => Object.values(state.pendingApprovals).filter((item) => item.status === "pending"),
        [state.pendingApprovals],
    );

    const activeThread =
        !showLaunchpad && state.activeThreadId !== undefined
            ? state.threads[state.activeThreadId]
            : undefined;
    const activeProject =
        activeThread !== undefined ? state.projects[activeThread.projectId] : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;

    const projectSettingsProject =
        projectSettingsTarget !== undefined
            ? state.projects[projectSettingsTarget.projectId]
            : undefined;

    // Auto-select first available alive thread once shell snapshot arrives unless user opened Launchpad
    useEffect(() => {
        if (showLaunchpad || state.activeThreadId !== undefined || threads.length === 0) {
            return;
        }
        const preferred =
            threads.find(
                (thread) => thread.parentThreadId === undefined && thread.lifecycle === "alive",
            ) ??
            threads.find((thread) => thread.parentThreadId === undefined) ??
            threads[0];
        if (preferred !== undefined) {
            client.selectThread(preferred.id);
        }
    }, [client, showLaunchpad, state.activeThreadId, threads]);

    // Global keyboard shortcuts: Cmd/Ctrl+K, Cmd/Ctrl+,, Cmd/Ctrl+F
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            const mod = event.metaKey || event.ctrlKey;
            if (!mod) {
                return;
            }
            const key = event.key.toLowerCase();
            if (key === "k") {
                event.preventDefault();
                setCommandPaletteOpen((prev) => !prev);
                return;
            }
            if (key === ",") {
                event.preventDefault();
                setSettingsTab("general");
                setSettingsOpen(true);
                return;
            }
            if (
                key === "f" &&
                activeThread !== undefined &&
                !settingsOpen &&
                !commandPaletteOpen &&
                projectSettingsTarget === undefined
            ) {
                event.preventDefault();
                setFindOpen(true);
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [activeThread, settingsOpen, commandPaletteOpen, projectSettingsTarget]);

    const reportCommandError = useStableCallback((err: unknown): void => {
        const message = err instanceof Error ? err.message : String(err);
        setErrorToast(message);
    });

    const handleChangeTheme = useStableCallback((next: ThemeMode): void => {
        setTheme(next);
        applyTheme(next);
    });

    const handleToggleTheme = useStableCallback((): void => {
        handleChangeTheme(theme === "dark" ? "light" : "dark");
    });

    const handleSelectThread = useStableCallback((threadId: string): void => {
        setShowLaunchpad(false);
        setFindOpen(false);
        client.selectThread(threadId);
    });

    const handleOpenLaunchpad = useStableCallback((): void => {
        setShowLaunchpad(true);
        setFindOpen(false);
    });

    const handleOpenSheetToKind = useStableCallback(
        (kind: Exclude<WorkspacePanelKind, "launcher">): void => {
            setSheetOpen(true);
            setSheetTabs((prev) => {
                const existing = prev.find((tab) => tab.kind === kind);
                if (existing !== undefined) {
                    setActiveSheetTabId(existing.id);
                    return prev;
                }
                const launcher = prev.find((tab) => tab.kind === "launcher");
                if (launcher !== undefined) {
                    setActiveSheetTabId(launcher.id);
                    return prev.map((tab) => (tab.id === launcher.id ? { ...tab, kind } : tab));
                }
                const created = createWorkspaceTab(kind);
                setActiveSheetTabId(created.id);
                return [...prev, created];
            });
        },
    );

    const handleToggleSheet = useStableCallback((): void => {
        setSheetOpen((prev) => {
            if (!prev && sheetTabs.length === 0) {
                const tab = createWorkspaceTab("launcher");
                setSheetTabs([tab]);
                setActiveSheetTabId(tab.id);
            }
            return !prev;
        });
    });

    const handleAddLauncherTab = useStableCallback((): void => {
        const tab = createWorkspaceTab("launcher");
        setSheetTabs((prev) => [...prev, tab]);
        setActiveSheetTabId(tab.id);
    });

    const handleOpenPanelInActiveTab = useStableCallback(
        (kind: Exclude<WorkspacePanelKind, "launcher">): void => {
            setSheetTabs((prev) =>
                prev.map((tab) => (tab.id === activeSheetTabId ? { ...tab, kind } : tab)),
            );
        },
    );

    const handleCloseSheetTab = useStableCallback((tabId: string): void => {
        setSheetTabs((prev) => {
            const next = prev.filter((t) => t.id !== tabId);
            if (next.length === 0) {
                const fresh = createWorkspaceTab("launcher");
                setActiveSheetTabId(fresh.id);
                setSheetOpen(false);
                return [fresh];
            }
            if (activeSheetTabId === tabId) {
                setActiveSheetTabId(next[next.length - 1].id);
            }
            return next;
        });
    });

    const handleTogglePinThread = useStableCallback((thread: ThreadRecord): void => {
        const nextPinned = !(thread.pinned === true || pinnedSet.has(thread.id));
        setPinnedIds((prev) => {
            const next = nextPinned
                ? prev.includes(thread.id)
                    ? prev
                    : [...prev, thread.id]
                : prev.filter((id) => id !== thread.id);
            savePinnedThreadIds(next);
            return next;
        });
        void client
            .updateThread({ threadId: thread.id, pinned: nextPinned })
            .catch(reportCommandError);
    });

    const handleRenameThread = useStableCallback((threadId: string, title: string): void => {
        void client.updateThread({ threadId, title }).catch(reportCommandError);
    });

    const handleArchiveThread = useStableCallback((threadId: string): void => {
        void client.updateThread({ threadId, archived: true }).catch(reportCommandError);
    });

    const handleDeleteThread = useStableCallback((threadId: string): void => {
        void client.deleteThread(threadId).catch(reportCommandError);
    });

    const handleCopyPath = useStableCallback((path: string): void => {
        copyTextToClipboard(path);
    });

    const handleOpenSettings = useStableCallback((tab: SettingsTabId): void => {
        setSettingsTab(tab);
        setSettingsOpen(true);
    });

    const handleOpenProjectSettings = useStableCallback(
        (projectId: string, subTab: ProjectSettingsSubTab = "general"): void => {
            setProjectSettingsTarget({ projectId, subTab });
        },
    );

    const handleRunScript = useStableCallback((script: ProjectScriptRecord): void => {
        setTerminalOpen(true);
        setPendingScriptCommand(script.command);
    });

    const handleSendMessage = useStableCallback(
        (
            threadId: string,
            message: string,
            mode: InteractMode,
            executionMode: ExecutionMode,
            attachments?: readonly AttachmentRecord[],
        ): void => {
            void client
                .sendMessage({
                    threadId,
                    message,
                    mode,
                    executionMode,
                    ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
                })
                .catch(reportCommandError);
        },
    );

    const handleLaunchpadSend = useStableCallback(
        (input: {
            projectId: string;
            driverInstanceId?: string;
            model?: string;
            reasoningEffort?: ReasoningEffort;
            approvalProfile?: ApprovalProfile;
            executionMode: ExecutionMode;
            message: string;
            attachments?: readonly AttachmentRecord[];
        }): void => {
            const project = state.projects[input.projectId];
            const firstLine = input.message.split("\n")[0]?.trim() ?? "";
            const title = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
            void client
                .createThread({
                    projectId: input.projectId,
                    title: title.length > 0 ? title : undefined,
                    driverInstanceId: input.driverInstanceId,
                    model: input.model,
                    reasoningEffort: input.reasoningEffort,
                    approvalProfile: input.approvalProfile,
                    executionMode: input.executionMode,
                    worktree: project?.gitWorktreeDefault ?? false,
                    origin: "user",
                })
                .then((result) => {
                    const createdId = extractCreatedThreadId(result);
                    if (createdId !== undefined) {
                        setShowLaunchpad(false);
                        client.selectThread(createdId);
                        return client.sendMessage({
                            threadId: createdId,
                            message: input.message,
                            mode: "followUp",
                            executionMode: input.executionMode,
                            ...(input.attachments !== undefined && input.attachments.length > 0
                                ? { attachments: input.attachments }
                                : {}),
                        });
                    }
                    return undefined;
                })
                .catch(reportCommandError);
        },
    );

    const handleAbortThread = useStableCallback((threadId: string): void => {
        void client.abortThread(threadId).catch(reportCommandError);
    });

    const handleRollbackTurn = useStableCallback((threadId: string, turnId: string): void => {
        void client.rollbackThread(threadId, turnId).catch(reportCommandError);
    });

    const handleCompactThread = useStableCallback((threadId: string): void => {
        void client.compactThread(threadId).catch(reportCommandError);
    });

    const handleTerminateThread = useStableCallback((threadId: string): void => {
        void client.terminateThread(threadId, "Terminated from WebUI").catch(reportCommandError);
    });

    const handleSelectModel = useStableCallback(
        (threadId: string, driverInstanceId: string, model?: string): void => {
            void client.switchDriver(threadId, driverInstanceId, model).catch(reportCommandError);
        },
    );

    const handleToggleFavoriteModel = useStableCallback(
        (driverInstanceId: string, model: string): void => {
            void client.toggleFavoriteModel(driverInstanceId, model).catch(reportCommandError);
        },
    );

    const handleChangeReasoningEffort = useStableCallback(
        (threadId: string, reasoningEffort: ReasoningEffort): void => {
            void client.updateThread({ threadId, reasoningEffort }).catch(reportCommandError);
        },
    );

    const handleChangeApprovalProfile = useStableCallback(
        (threadId: string, approvalProfile: ApprovalProfile): void => {
            void client.updateThread({ threadId, approvalProfile }).catch(reportCommandError);
        },
    );

    const handleChangeExecutionMode = useStableCallback(
        (threadId: string, executionMode: ExecutionMode): void => {
            void client.updateThread({ threadId, executionMode }).catch(reportCommandError);
        },
    );

    const handleEditQueuedTurn = useStableCallback(
        (threadId: string, turnId: string, message: string): void => {
            void client.editQueuedTurn(threadId, turnId, message).catch(reportCommandError);
        },
    );

    const handleCancelQueuedTurn = useStableCallback((threadId: string, turnId: string): void => {
        void client.cancelQueuedTurn(threadId, turnId).catch(reportCommandError);
    });

    const handleResolveApproval = useStableCallback(
        async (payload: ResolveApprovalPayload): Promise<void> => {
            try {
                await client.resolveApproval(payload.approvalId, payload.decision, undefined, {
                    rulePattern: payload.rulePattern,
                    ruleLabel: payload.ruleLabel,
                });
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleResync = useStableCallback((): void => {
        if (state.connectionState === "connected") {
            client.resync();
        } else {
            client.connect();
        }
    });

    const handleProbeConnection = useStableCallback((): void => {
        void client.probeConnection();
    });

    const handleApplyToken = useStableCallback((token: string): void => {
        setStoredToken(token);
        client.disconnect();
        client.connect();
    });

    const handleClearToken = useStableCallback((): void => {
        setStoredToken(undefined);
        client.disconnect();
        client.connect();
    });

    const handleAddDiffComment = useStableCallback(
        (
            threadId: string,
            filePath: string,
            line: number,
            body: string,
            sendToAgent: boolean,
        ): void => {
            void client
                .addDiffComment({
                    threadId,
                    filePath,
                    line,
                    body,
                    sendToAgent,
                })
                .catch(reportCommandError);
        },
    );

    const handleResolveDiffComment = useStableCallback(
        (threadId: string, commentId: string, resolved: boolean): void => {
            void client.resolveDiffComment(threadId, commentId, resolved).catch(reportCommandError);
        },
    );

    const handleRefreshDiff = useStableCallback((threadId: string): void => {
        void client.refreshDiff(threadId).catch(reportCommandError);
    });

    const handleUpsertDriver = useStableCallback(
        async (config: DriverInstanceConfig): Promise<void> => {
            await client.upsertDriver(config);
        },
    );

    const handleDeleteDriver = useStableCallback(
        async (driverInstanceId: string): Promise<void> => {
            try {
                await client.deleteDriver(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleProbeDrivers = useStableCallback(
        async (driverInstanceId?: string): Promise<void> => {
            try {
                await client.probeDrivers(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleUpdateProject = useStableCallback(
        async (payload: ProjectUpdatePayload): Promise<void> => {
            await client.updateProject(payload);
        },
    );

    const handleDeleteProject = useStableCallback(async (projectId: string): Promise<void> => {
        try {
            await client.deleteProject(projectId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleUpsertMemory = useStableCallback(
        async (input: {
            scope: MemoryScope;
            projectId?: string;
            threadId?: string;
            key: string;
            title: string;
            content: string;
            tags: string[];
            sourceThreadPath?: string;
        }): Promise<void> => {
            await client.upsertMemory(input);
        },
    );

    const handleDeleteMemory = useStableCallback(async (memoryId: string): Promise<void> => {
        try {
            await client.deleteMemory(memoryId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleUpsertSchedule = useStableCallback(
        async (input: ScheduleUpsertPayload): Promise<void> => {
            await client.upsertSchedule(input);
        },
    );

    const handleDeleteSchedule = useStableCallback(async (scheduleId: string): Promise<void> => {
        try {
            await client.deleteSchedule(scheduleId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleTriggerSchedule = useStableCallback(async (scheduleId: string): Promise<void> => {
        try {
            await client.triggerSchedule(scheduleId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleCreateProject = useStableCallback(
        async (input: {
            name: string;
            instance: string;
            path: string;
            defaultDriverInstanceId?: string;
            gitWorktreeDefault: boolean;
            instructions?: string;
        }): Promise<void> => {
            await client.createProject({
                name: input.name,
                target: {
                    instance: input.instance,
                    path: input.path,
                },
                defaultDriverInstanceId: input.defaultDriverInstanceId,
                gitWorktreeDefault: input.gitWorktreeDefault,
                instructions: input.instructions,
            });
        },
    );

    const handleCreateThread = useStableCallback(
        async (input: {
            projectId: string;
            title?: string;
            driverInstanceId?: string;
            executionMode: ExecutionMode;
            worktree: boolean;
        }): Promise<void> => {
            const result = await client.createThread({
                projectId: input.projectId,
                title: input.title,
                driverInstanceId: input.driverInstanceId,
                executionMode: input.executionMode,
                worktree: input.worktree,
                origin: "user",
            });
            const createdId = extractCreatedThreadId(result);
            if (createdId !== undefined) {
                setShowLaunchpad(false);
                client.selectThread(createdId);
            }
        },
    );

    const handleSpawnChild = useStableCallback(
        async (input: {
            parentThread: ThreadRecord;
            name: string;
            driverInstanceId?: string;
            task: string;
            worktree: boolean;
            executionMode: ExecutionMode;
        }): Promise<void> => {
            const result = await client.createThread({
                projectId: input.parentThread.projectId,
                sid: input.parentThread.sid,
                parentThreadId: input.parentThread.id,
                name: input.name,
                title: input.name,
                origin: "user",
                driverInstanceId: input.driverInstanceId,
                executionMode: input.executionMode,
                worktree: input.worktree,
            });
            const createdId = extractCreatedThreadId(result);
            if (createdId !== undefined) {
                setShowLaunchpad(false);
                client.selectThread(createdId);
                if (input.task.length > 0) {
                    await client.sendMessage({
                        threadId: createdId,
                        message: input.task,
                        mode: "followUp",
                        executionMode: input.executionMode,
                    });
                }
            }
        },
    );

    const handleListWorkspaceFiles = useStableCallback(
        async (threadId: string, query?: string): Promise<string[]> => {
            const res = await client.listWorkspaceFiles(threadId, query, 60);
            return res.files;
        },
    );

    const handleReadWorkspaceFile = useStableCallback((threadId: string, path: string) =>
        client.readWorkspaceFile(threadId, path),
    );

    const handleUploadAttachment = useStableCallback(
        (input: { name: string; mimeType: string; dataBase64: string }) =>
            client.uploadAttachment(input),
    );

    const handleRunTerminalCommand = useStableCallback((threadId: string, command: string) =>
        client.runTerminalCommand(threadId, command),
    );

    const effectiveDiffFiles = useMemo(() => {
        if (activeDetail === undefined) {
            return [];
        }
        if (activeDetail.diff.length > 0) {
            return activeDetail.diff;
        }
        return extractDiffFilesFromItems(activeDetail.items);
    }, [activeDetail]);

    const diffComments = activeDetail?.diffComments ?? [];

    const shellClasses = [
        "workspace-shell",
        sidebarCollapsed ? "workspace-shell--sidebar-collapsed" : undefined,
        sheetOpen
            ? sheetWide
                ? "workspace-shell--sheet-wide"
                : "workspace-shell--sheet-open"
            : "workspace-shell--sheet-closed",
    ]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <div className={shellClasses}>
            <Sidebar
                connectionState={state.connectionState}
                projects={projects}
                threads={threads}
                drivers={state.drivers}
                activeThreadId={activeThread?.id}
                pinnedThreadIds={pinnedSet}
                theme={theme}
                collapsed={sidebarCollapsed}
                mobileOpen={mobileSidebarOpen}
                onSelectThread={handleSelectThread}
                onOpenLaunchpad={handleOpenLaunchpad}
                onToggleTheme={handleToggleTheme}
                onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
                onOpenNewThread={(projectId) => {
                    setNewThreadProjectId(projectId);
                    setNewThreadOpen(true);
                }}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenProjectSettings={(projectId) =>
                    handleOpenProjectSettings(projectId, "general")
                }
                onDeleteProject={(projectId) => void handleDeleteProject(projectId)}
                onOpenSettings={handleOpenSettings}
                onTogglePinThread={handleTogglePinThread}
                onRenameThread={handleRenameThread}
                onSpawnSubagent={(thread) => setSpawnParentThread(thread)}
                onArchiveThread={handleArchiveThread}
                onDeleteThread={handleDeleteThread}
                onCopyPath={handleCopyPath}
                onCloseMobile={() => setMobileSidebarOpen(false)}
            />

            <ChatView
                connectionState={state.connectionState}
                connectionError={state.connectionError}
                activeThread={activeThread}
                activeProject={activeProject}
                projects={projects}
                threadDetail={activeDetail}
                allThreads={threads}
                drivers={state.drivers}
                favoriteModels={state.favoriteModels}
                skills={state.skills}
                pendingApprovals={pendingApprovals}
                diffFiles={effectiveDiffFiles}
                sidebarCollapsed={sidebarCollapsed}
                detailsOpen={detailsOpen}
                terminalOpen={terminalOpen}
                sheetOpen={sheetOpen}
                pendingScriptCommand={pendingScriptCommand}
                findOpen={findOpen}
                onCloseFind={() => setFindOpen(false)}
                onSelectThread={handleSelectThread}
                onSendMessage={handleSendMessage}
                onLaunchpadSend={handleLaunchpadSend}
                onAbortThread={handleAbortThread}
                onRollbackTurn={handleRollbackTurn}
                onCompactThread={handleCompactThread}
                onSelectModel={handleSelectModel}
                onToggleFavoriteModel={handleToggleFavoriteModel}
                onChangeReasoningEffort={handleChangeReasoningEffort}
                onChangeApprovalProfile={handleChangeApprovalProfile}
                onChangeExecutionMode={handleChangeExecutionMode}
                onEditQueuedTurn={handleEditQueuedTurn}
                onCancelQueuedTurn={handleCancelQueuedTurn}
                onResolveApproval={handleResolveApproval}
                onSearchWorkspaceFiles={handleListWorkspaceFiles}
                onUploadAttachment={handleUploadAttachment}
                onRunTerminalCommand={handleRunTerminalCommand}
                onRunScript={handleRunScript}
                onConsumePendingScript={() => setPendingScriptCommand(undefined)}
                onResync={handleResync}
                onApplyToken={handleApplyToken}
                onClearToken={handleClearToken}
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenProjectSettings={handleOpenProjectSettings}
                onOpenSettings={handleOpenSettings}
                onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                onToggleSidebarCollapse={() => setSidebarCollapsed((prev) => !prev)}
                onToggleDetails={() => setDetailsOpen((prev) => !prev)}
                onToggleTerminal={() => setTerminalOpen((prev) => !prev)}
                onToggleSheet={handleToggleSheet}
                onOpenDiffSheet={() => handleOpenSheetToKind("diff")}
                onOpenSubagentsSheet={() => handleOpenSheetToKind("subagents")}
                onToggleMobileSidebar={() => setMobileSidebarOpen((prev) => !prev)}
                onCopyPath={handleCopyPath}
            />

            <WorkspaceSheet
                open={sheetOpen}
                tabs={sheetTabs}
                activeTabId={activeSheetTabId}
                wide={sheetWide}
                activeThread={activeThread}
                activeProject={activeProject}
                allThreads={threads}
                drivers={state.drivers}
                instances={state.instances}
                controlConnected={state.controlConnected}
                diffFiles={effectiveDiffFiles}
                diffComments={diffComments}
                onSelectTab={setActiveSheetTabId}
                onAddLauncherTab={handleAddLauncherTab}
                onOpenPanelInActiveTab={handleOpenPanelInActiveTab}
                onCloseTab={handleCloseSheetTab}
                onToggleWide={() => setSheetWide((prev) => !prev)}
                onCloseSheet={() => setSheetOpen(false)}
                onSelectThread={handleSelectThread}
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onOpenNewThread={(projectId) => {
                    setNewThreadProjectId(projectId);
                    setNewThreadOpen(true);
                }}
                onAbortThread={handleAbortThread}
                onTerminateThread={handleTerminateThread}
                onAddDiffComment={handleAddDiffComment}
                onResolveDiffComment={handleResolveDiffComment}
                onRefreshDiff={handleRefreshDiff}
                onListWorkspaceFiles={handleListWorkspaceFiles}
                onReadWorkspaceFile={handleReadWorkspaceFile}
                onRunTerminalCommand={handleRunTerminalCommand}
            />

            <ProjectSettingsModal
                open={projectSettingsProject !== undefined}
                project={projectSettingsProject}
                initialSubTab={projectSettingsTarget?.subTab}
                drivers={state.drivers}
                instances={state.instances}
                memories={memories}
                schedules={schedules}
                onClose={() => setProjectSettingsTarget(undefined)}
                onUpdateProject={handleUpdateProject}
                onDeleteProject={handleDeleteProject}
                onUpsertMemory={handleUpsertMemory}
                onDeleteMemory={handleDeleteMemory}
                onUpsertSchedule={handleUpsertSchedule}
                onDeleteSchedule={handleDeleteSchedule}
                onTriggerSchedule={handleTriggerSchedule}
                onRunScript={handleRunScript}
            />

            <SettingsModal
                open={settingsOpen}
                initialTab={settingsTab}
                theme={theme}
                connectionState={state.connectionState}
                connectionError={state.connectionError}
                eventLogId={state.eventLogId}
                shellSeq={state.shellSeq}
                controlConnected={state.controlConnected}
                projects={projects}
                drivers={state.drivers}
                instances={state.instances}
                channels={state.channels}
                memories={memories}
                schedules={schedules}
                activeThread={activeThread}
                onClose={() => setSettingsOpen(false)}
                onChangeTheme={handleChangeTheme}
                onUpsertDriver={handleUpsertDriver}
                onDeleteDriver={handleDeleteDriver}
                onProbeDrivers={handleProbeDrivers}
                onUpdateProject={handleUpdateProject}
                onDeleteProject={handleDeleteProject}
                onUpsertMemory={handleUpsertMemory}
                onDeleteMemory={handleDeleteMemory}
                onUpsertSchedule={handleUpsertSchedule}
                onDeleteSchedule={handleDeleteSchedule}
                onTriggerSchedule={handleTriggerSchedule}
                onRunScript={handleRunScript}
                onProbeConnection={handleProbeConnection}
                onResync={handleResync}
            />

            <CommandPalette
                open={commandPaletteOpen}
                projects={projects}
                threads={threads}
                hasActiveThread={activeThread !== undefined}
                onClose={() => setCommandPaletteOpen(false)}
                onSelectThread={handleSelectThread}
                onOpenNewThread={(projectId) => {
                    setNewThreadProjectId(projectId);
                    setNewThreadOpen(true);
                }}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenProjectSettings={(projectId) =>
                    handleOpenProjectSettings(projectId, "general")
                }
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onOpenSettings={handleOpenSettings}
                onToggleTheme={handleToggleTheme}
                onToggleThreadDetails={() => setDetailsOpen((prev) => !prev)}
                onToggleTerminalDrawer={() => setTerminalOpen((prev) => !prev)}
                onToggleWorkspaceSheet={handleToggleSheet}
                onCompactContext={() => {
                    if (activeThread !== undefined) {
                        handleCompactThread(activeThread.id);
                    }
                }}
                onToggleSidebar={() => setSidebarCollapsed((prev) => !prev)}
            />

            <NewProjectModal
                open={newProjectOpen}
                drivers={state.drivers}
                instances={state.instances}
                onClose={() => setNewProjectOpen(false)}
                onSubmit={handleCreateProject}
            />

            <NewThreadModal
                open={newThreadOpen}
                projects={projects}
                drivers={state.drivers}
                initialProjectId={newThreadProjectId}
                onClose={() => setNewThreadOpen(false)}
                onSubmit={handleCreateThread}
            />

            <SpawnChildModal
                open={spawnParentThread !== undefined}
                parentThread={spawnParentThread}
                drivers={state.drivers}
                onClose={() => setSpawnParentThread(undefined)}
                onSubmit={handleSpawnChild}
            />

            {errorToast !== undefined ? (
                <div className="toast-error" role="alert">
                    <span style={{ flex: 1 }}>{errorToast}</span>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Dismiss error"
                        title="Dismiss"
                        onClick={() => setErrorToast(undefined)}
                    >
                        <XIcon size={13} />
                    </Button>
                </div>
            ) : null}
        </div>
    );
}

export function App(props: AppProps = {}) {
    return (
        <RenderErrorBoundary>
            <HarnessWorkspace {...props} />
        </RenderErrorBoundary>
    );
}
