import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalDecision,
    DriverKind,
    ExecutionMode,
    InteractMode,
    JsonValue,
    MemoryRecord,
    MemoryScope,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";
import { ChatView } from "./components/chat/ChatView.js";
import { InspectorPanel, type InspectorTabId } from "./components/inspector/InspectorPanel.js";
import { NewProjectModal } from "./components/modals/NewProjectModal.js";
import { NewThreadModal } from "./components/modals/NewThreadModal.js";
import { SpawnChildModal } from "./components/modals/SpawnChildModal.js";
import { Sidebar } from "./components/sidebar/Sidebar.js";
import { Button } from "./components/ui/Button.js";
import { XIcon } from "./components/ui/Icons.js";
import { useHarnessClient } from "./hooks/useHarnessClient.js";
import { useStableCallback } from "./hooks/useStableCallback.js";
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

export function App({ client: injectedClient }: AppProps = {}) {
    const { client, state } = useHarnessClient(injectedClient);

    const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme());
    const [inspectorOpen, setInspectorOpen] = useState(true);
    const [inspectorTab, setInspectorTab] = useState<InspectorTabId>("diff");
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [showLaunchpad, setShowLaunchpad] = useState(false);

    const [newProjectOpen, setNewProjectOpen] = useState(false);
    const [newThreadOpen, setNewThreadOpen] = useState(false);
    const [newThreadProjectId, setNewThreadProjectId] = useState<string | undefined>(undefined);
    const [spawnModalOpen, setSpawnModalOpen] = useState(false);

    const [fetchedMemories, setFetchedMemories] = useState<MemoryRecord[]>([]);
    const [errorToast, setErrorToast] = useState<string | undefined>(undefined);

    const projects = useMemo(() => Object.values(state.projects), [state.projects]);
    const threads = useMemo(() => Object.values(state.threads), [state.threads]);
    const pendingApprovals = useMemo(
        () => Object.values(state.pendingApprovals).filter((item) => item.status === "pending"),
        [state.pendingApprovals],
    );

    const mergedMemories = useMemo(() => {
        const byId = new Map<string, MemoryRecord>();
        for (const mem of fetchedMemories) {
            byId.set(mem.id, mem);
        }
        for (const mem of Object.values(state.memories)) {
            byId.set(mem.id, mem);
        }
        return Array.from(byId.values());
    }, [fetchedMemories, state.memories]);

    const activeThread =
        !showLaunchpad && state.activeThreadId !== undefined
            ? state.threads[state.activeThreadId]
            : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;

    // Auto-select the first available thread once shell snapshot arrives unless user opened Launchpad
    useEffect(() => {
        if (showLaunchpad || state.activeThreadId !== undefined || threads.length === 0) {
            return;
        }
        const preferred =
            threads.find((thread) => thread.parentThreadId === undefined) ?? threads[0];
        if (preferred !== undefined) {
            client.selectThread(preferred.id);
        }
    }, [client, showLaunchpad, state.activeThreadId, threads]);

    // Fetch memories from daemon REST API when connected
    useEffect(() => {
        if (state.connectionState !== "connected") {
            return undefined;
        }
        let cancelled = false;
        void client.listMemories({ limit: 100 }).then(
            (list) => {
                if (!cancelled) {
                    setFetchedMemories(list);
                }
            },
            () => {
                // Ignore if daemon doesn't expose HTTP memories or in WS-only test mode
            },
        );
        return () => {
            cancelled = true;
        };
    }, [client, state.connectionState]);

    const reportCommandError = useStableCallback((err: unknown): void => {
        const message = err instanceof Error ? err.message : String(err);
        setErrorToast(message);
    });

    const handleToggleTheme = useStableCallback((): void => {
        const next: ThemeMode = theme === "dark" ? "light" : "dark";
        setTheme(next);
        applyTheme(next);
    });

    const handleSelectThread = useStableCallback((threadId: string): void => {
        setShowLaunchpad(false);
        client.selectThread(threadId);
    });

    const handleOpenLaunchpad = useStableCallback((): void => {
        setShowLaunchpad(true);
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

    const handleAbortThread = useStableCallback((threadId: string): void => {
        void client.abortThread(threadId).catch(reportCommandError);
    });

    const handleTerminateThread = useStableCallback((threadId: string): void => {
        void client.terminateThread(threadId, "Terminated from WebUI").catch(reportCommandError);
    });

    const handleSwitchDriver = useStableCallback(
        (threadId: string, driverInstanceId: string): void => {
            void client.switchDriver(threadId, driverInstanceId).catch(reportCommandError);
        },
    );

    const handleResolveApproval = useStableCallback(
        (approvalId: string, decision: ApprovalDecision): void => {
            void client.resolveApproval(approvalId, decision).catch(reportCommandError);
        },
    );

    const handleResync = useStableCallback((): void => {
        if (state.connectionState === "connected") {
            client.resync();
        } else {
            client.connect();
        }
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

    const handleUpsertMemory = useStableCallback(
        (input: {
            scope: MemoryScope;
            projectId?: string;
            threadId?: string;
            key: string;
            title: string;
            content: string;
            tags: string[];
            sourceThreadPath?: string;
        }): void => {
            void client.upsertMemory(input).catch(reportCommandError);
        },
    );

    const handleDeleteMemory = useStableCallback((memoryId: string): void => {
        setFetchedMemories((prev) => prev.filter((item) => item.id !== memoryId));
        void client.deleteMemory(memoryId).catch(reportCommandError);
    });

    const handleCreateProject = useStableCallback(
        (input: {
            name: string;
            instance: string;
            path: string;
            defaultDriverInstanceId?: string;
            gitWorktreeDefault: boolean;
            instructions?: string;
        }): void => {
            void client
                .createProject({
                    name: input.name,
                    target: {
                        instance: input.instance,
                        path: input.path,
                    },
                    defaultDriverInstanceId: input.defaultDriverInstanceId,
                    gitWorktreeDefault: input.gitWorktreeDefault,
                    instructions: input.instructions,
                })
                .catch(reportCommandError);
        },
    );

    const handleCreateThread = useStableCallback(
        (input: {
            projectId: string;
            title?: string;
            driverInstanceId?: string;
            executionMode: ExecutionMode;
            worktree: boolean;
        }): void => {
            void client
                .createThread({
                    projectId: input.projectId,
                    title: input.title,
                    driverInstanceId: input.driverInstanceId,
                    executionMode: input.executionMode,
                    worktree: input.worktree,
                    origin: "user",
                })
                .then((result) => {
                    const createdId = extractCreatedThreadId(result);
                    if (createdId !== undefined) {
                        setShowLaunchpad(false);
                        client.selectThread(createdId);
                    }
                })
                .catch(reportCommandError);
        },
    );

    const handleSpawnChild = useStableCallback(
        (input: {
            parentThread: ThreadRecord;
            name: string;
            driverInstanceId?: string;
            task: string;
            worktree: boolean;
            executionMode: ExecutionMode;
        }): void => {
            void client
                .createThread({
                    projectId: input.parentThread.projectId,
                    sid: input.parentThread.sid,
                    parentThreadId: input.parentThread.id,
                    name: input.name,
                    title: input.name,
                    origin: "user",
                    driverInstanceId: input.driverInstanceId,
                    executionMode: input.executionMode,
                    worktree: input.worktree,
                })
                .then((result) => {
                    const createdId = extractCreatedThreadId(result);
                    if (createdId !== undefined) {
                        setShowLaunchpad(false);
                        client.selectThread(createdId);
                        if (input.task.length > 0) {
                            return client.sendMessage({
                                threadId: createdId,
                                message: input.task,
                                mode: "followUp",
                                executionMode: input.executionMode,
                            });
                        }
                    }
                    return undefined;
                })
                .catch(reportCommandError);
        },
    );

    const handleQuickLaunchDriver = useStableCallback(
        (driverKind: DriverKind, driverInstanceId?: string): void => {
            const targetProject = projects[0];
            if (targetProject === undefined) {
                setNewProjectOpen(true);
                return;
            }
            handleCreateThread({
                projectId: targetProject.id,
                title: `${driverKind.toUpperCase()} Session`,
                driverInstanceId,
                executionMode: "local-hybrid",
                worktree: targetProject.gitWorktreeDefault ?? false,
            });
        },
    );

    const diffFiles = activeDetail?.diff ?? [];
    const diffComments = activeDetail?.diffComments ?? [];

    return (
        <div
            className={`workspace-shell${inspectorOpen ? "" : " workspace-shell--inspector-hidden"}`}
        >
            <Sidebar
                connectionState={state.connectionState}
                controlConnected={state.controlConnected}
                projects={projects}
                threads={threads}
                drivers={state.drivers}
                instances={state.instances}
                channels={state.channels}
                activeThreadId={activeThread?.id}
                theme={theme}
                mobileOpen={mobileSidebarOpen}
                onSelectThread={handleSelectThread}
                onOpenLaunchpad={handleOpenLaunchpad}
                onToggleTheme={handleToggleTheme}
                onOpenNewThread={(projectId) => {
                    setNewThreadProjectId(projectId);
                    setNewThreadOpen(true);
                }}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenSystemInspector={() => {
                    setInspectorOpen(true);
                    setInspectorTab("system");
                }}
                onCloseMobile={() => setMobileSidebarOpen(false)}
            />

            <ChatView
                connectionState={state.connectionState}
                connectionError={state.connectionError}
                activeThread={activeThread}
                threadDetail={activeDetail}
                allThreads={threads}
                drivers={state.drivers}
                pendingApprovals={pendingApprovals}
                inspectorOpen={inspectorOpen}
                diffCount={diffFiles.length}
                onSelectThread={handleSelectThread}
                onSendMessage={handleSendMessage}
                onAbortThread={handleAbortThread}
                onSwitchDriver={handleSwitchDriver}
                onResolveApproval={handleResolveApproval}
                onResync={handleResync}
                onOpenSpawnModal={() => setSpawnModalOpen(true)}
                onQuickLaunchDriver={handleQuickLaunchDriver}
                onToggleInspector={() => setInspectorOpen((prev) => !prev)}
                onOpenDiffTab={() => {
                    setInspectorOpen(true);
                    setInspectorTab("diff");
                }}
                onToggleMobileSidebar={() => setMobileSidebarOpen((prev) => !prev)}
            />

            {inspectorOpen ? (
                <InspectorPanel
                    activeTab={inspectorTab}
                    onChangeTab={setInspectorTab}
                    activeThread={activeThread}
                    allThreads={threads}
                    diffFiles={diffFiles}
                    diffComments={diffComments}
                    memories={mergedMemories}
                    drivers={state.drivers}
                    instances={state.instances}
                    channels={state.channels}
                    controlConnected={state.controlConnected}
                    onSelectThread={handleSelectThread}
                    onAbortThread={handleAbortThread}
                    onTerminateThread={handleTerminateThread}
                    onAddDiffComment={handleAddDiffComment}
                    onSpawnChild={handleSpawnChild}
                    onUpsertMemory={handleUpsertMemory}
                    onDeleteMemory={handleDeleteMemory}
                />
            ) : null}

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
                open={spawnModalOpen}
                parentThread={activeThread}
                drivers={state.drivers}
                onClose={() => setSpawnModalOpen(false)}
                onSubmit={handleSpawnChild}
            />

            {errorToast !== undefined ? (
                <div className="toast-error" role="alert">
                    <span style={{ flex: 1 }}>{errorToast}</span>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Dismiss error"
                        onClick={() => setErrorToast(undefined)}
                    >
                        <XIcon size={13} />
                    </Button>
                </div>
            ) : null}
        </div>
    );
}
