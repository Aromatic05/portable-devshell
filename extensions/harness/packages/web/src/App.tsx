import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalDecision,
    DriverInstanceConfig,
    ExecutionMode,
    InteractMode,
    JsonValue,
    MemoryScope,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";
import { ChatView } from "./components/chat/ChatView.js";
import { ContextCard } from "./components/inspector/ContextCard.js";
import { CommandPalette } from "./components/modals/CommandPalette.js";
import { NewProjectModal } from "./components/modals/NewProjectModal.js";
import { NewThreadModal } from "./components/modals/NewThreadModal.js";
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

function HarnessWorkspace({ client: injectedClient }: AppProps) {
    const { client, state } = useHarnessClient(injectedClient);

    const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme());
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [contextOpen, setContextOpen] = useState<boolean>(() =>
        typeof window !== "undefined" ? window.innerWidth > 1180 : true,
    );
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [showLaunchpad, setShowLaunchpad] = useState(false);

    const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedThreadIds());
    const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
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
            if (key === "f" && activeThread !== undefined && !settingsOpen && !commandPaletteOpen) {
                event.preventDefault();
                setFindOpen(true);
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [activeThread, settingsOpen, commandPaletteOpen]);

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

    const handleTogglePinThread = useStableCallback((threadId: string): void => {
        setPinnedIds((prev) => {
            const next = prev.includes(threadId)
                ? prev.filter((id) => id !== threadId)
                : [...prev, threadId];
            savePinnedThreadIds(next);
            return next;
        });
    });

    const handleCopyPath = useStableCallback((path: string): void => {
        copyTextToClipboard(path);
    });

    const handleOpenSettings = useStableCallback((tab: SettingsTabId): void => {
        setSettingsTab(tab);
        setSettingsOpen(true);
    });

    const handleSendMessage = useStableCallback(
        (
            threadId: string,
            message: string,
            mode: InteractMode,
            executionMode: ExecutionMode,
        ): void => {
            void client
                .sendMessage({
                    threadId,
                    message,
                    mode,
                    executionMode,
                })
                .catch(reportCommandError);
        },
    );

    const handleLaunchpadSend = useStableCallback(
        (input: {
            projectId: string;
            driverInstanceId?: string;
            executionMode: ExecutionMode;
            message: string;
        }): void => {
            const project = state.projects[input.projectId];
            const firstLine = input.message.split("\n")[0]?.trim() ?? "";
            const title = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
            void client
                .createThread({
                    projectId: input.projectId,
                    title: title.length > 0 ? title : undefined,
                    driverInstanceId: input.driverInstanceId,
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

    const handleTerminateThread = useStableCallback((threadId: string): void => {
        void client.terminateThread(threadId, "Archived from WebUI").catch(reportCommandError);
    });

    const handleSwitchDriver = useStableCallback(
        (threadId: string, driverInstanceId: string): void => {
            void client.switchDriver(threadId, driverInstanceId).catch(reportCommandError);
        },
    );

    const handleResolveApproval = useStableCallback(
        async (approvalId: string, decision: ApprovalDecision): Promise<void> => {
            try {
                await client.resolveApproval(approvalId, decision);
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

    // Diff files: prefer threadDetail.diff, automatically fall back to diff_summary items in transcript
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
    const activeTurns = activeDetail?.turns ?? [];

    const shellClasses = [
        "workspace-shell",
        sidebarCollapsed ? "workspace-shell--sidebar-collapsed" : undefined,
        !contextOpen ? "workspace-shell--context-hidden" : undefined,
    ]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <div className={shellClasses}>
            <Sidebar
                connectionState={state.connectionState}
                projects={projects}
                threads={threads}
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
                onOpenSettings={handleOpenSettings}
                onTogglePinThread={handleTogglePinThread}
                onSpawnSubagent={(thread) => setSpawnParentThread(thread)}
                onTerminateThread={handleTerminateThread}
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
                pendingApprovals={pendingApprovals}
                sidebarCollapsed={sidebarCollapsed}
                contextOpen={contextOpen}
                diffCount={effectiveDiffFiles.length}
                findOpen={findOpen}
                onCloseFind={() => setFindOpen(false)}
                onSelectThread={handleSelectThread}
                onSendMessage={handleSendMessage}
                onLaunchpadSend={handleLaunchpadSend}
                onAbortThread={handleAbortThread}
                onRollbackTurn={handleRollbackTurn}
                onSwitchDriver={handleSwitchDriver}
                onResolveApproval={handleResolveApproval}
                onResync={handleResync}
                onApplyToken={handleApplyToken}
                onClearToken={handleClearToken}
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                onToggleSidebarCollapse={() => setSidebarCollapsed((prev) => !prev)}
                onToggleContextCard={() => setContextOpen((prev) => !prev)}
                onOpenDiffCard={() => setContextOpen(true)}
                onToggleMobileSidebar={() => setMobileSidebarOpen((prev) => !prev)}
                onCopyPath={handleCopyPath}
            />

            <ContextCard
                open={contextOpen}
                activeThread={activeThread}
                allThreads={threads}
                turns={activeTurns}
                diffFiles={effectiveDiffFiles}
                diffComments={diffComments}
                onClose={() => setContextOpen(false)}
                onSelectThread={handleSelectThread}
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onAbortThread={handleAbortThread}
                onTerminateThread={handleTerminateThread}
                onAddDiffComment={handleAddDiffComment}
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
                drivers={state.drivers}
                instances={state.instances}
                channels={state.channels}
                memories={memories}
                activeThread={activeThread}
                onClose={() => setSettingsOpen(false)}
                onChangeTheme={handleChangeTheme}
                onUpsertDriver={handleUpsertDriver}
                onDeleteDriver={handleDeleteDriver}
                onUpsertMemory={handleUpsertMemory}
                onDeleteMemory={handleDeleteMemory}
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
                onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                onOpenSettings={handleOpenSettings}
                onToggleTheme={handleToggleTheme}
                onToggleContextCard={() => setContextOpen((prev) => !prev)}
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
