import { selectActiveSession, selectActiveThread } from "@portable-devshell/harness-client-runtime";
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    type PointerEvent as ReactPointerEvent,
} from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { collectDriverModels, pickBestDefaultDriver } from "../../lib/format.js";
import chatStyles from "../../styles/Chat.module.css";
import inspectorStyles from "../../styles/Inspector.module.css";
import shellStyles from "../../styles/Shell.module.css";
import { EdgeTerminalTab } from "../inspector/EdgeTerminalTab.js";
import { MessageSquareIcon, SparklesIcon, UsersIcon } from "../ui/Icons.js";
import { Btn, Monogram } from "../ui/Primitives.js";
import { ChatHeader } from "./ChatHeader.js";
import { Composer } from "./Composer.js";
import { SessionDetailsCard } from "./SessionDetailsCard.js";
import { ThreadPane } from "./ThreadPane.js";

export interface ChatViewProps {
    readonly sidebarOpen: boolean;
    readonly onToggleSidebar: () => void;
    readonly findOpen: boolean;
    readonly onSetFindOpen: (open: boolean) => void;
    readonly terminalOpen?: boolean;
    readonly terminalHeight?: number;
    readonly onToggleTerminal?: () => void;
    readonly onStartTerminalResize?: (e: ReactPointerEvent) => void;
}

export function ChatView({
    sidebarOpen,
    onToggleSidebar,
    findOpen,
    onSetFindOpen,
    terminalOpen = false,
    terminalHeight = 240,
    onToggleTerminal,
    onStartTerminalResize,
}: ChatViewProps) {
    const { client, newThreadIntent, openNewThread } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const runAction = useRunAction();

    const session = selectActiveSession(state);
    const activeThread = selectActiveThread(state);
    const prevSessionIdRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (!session || session.id === prevSessionIdRef.current) return;
        prevSessionIdRef.current = session.id;
        if (state.server.inbox[session.id]?.unread) {
            void client.inbox.markUnread({ sessionId: session.id, unread: false }).catch(() => {});
        }
    }, [client.inbox, session, state.server.inbox]);

    const projects = useMemo(
        () =>
            Object.values(state.server.projects).sort(
                (a, b) =>
                    Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)) ||
                    a.createdAt.localeCompare(b.createdAt),
            ),
        [state.server.projects],
    );

    const selectedProject = useMemo(
        () => projects.find((p) => p.id === newThreadIntent.projectId) ?? projects[0],
        [projects, newThreadIntent.projectId],
    );

    const handleStartScratch = useCallback(() => {
        void runAction(async () => {
            const enabled = Object.values(state.server.drivers).filter((d) => d.enabled);
            const drv =
                (state.server.settings.defaultDriverInstanceId
                    ? state.server.drivers[state.server.settings.defaultDriverInstanceId]
                    : undefined) ?? pickBestDefaultDriver(enabled);
            const model = drv?.defaultModel ?? collectDriverModels(drv)[0]?.id;
            const scratch = await client.projects.openScratch();
            const created = await client.sessions.create({
                projectId: scratch.id,
                ...(drv?.id ? { driverInstanceId: drv.id } : {}),
                ...(model ? { model } : {}),
                executionMode: state.server.settings.defaultExecutionMode,
                approvalProfile: state.server.settings.defaultApprovalProfile,
            });
            client.navigate({
                view: "chat",
                sessionId: created.session.id,
                threadId: created.thread.id,
            });
        });
    }, [client, runAction, state.server.drivers, state.server.settings]);

    const handleAskInSideChat = useCallback(
        (text: string) => {
            if (!session) return;
            client.openSheetPanel(session.id, "side-chat");
            const existing = Object.values(state.server.threads)
                .filter((th) => th.sessionId === session.id && th.role === "sidechat")
                .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                .at(-1);
            if (existing) {
                client.setSheetState(session.id, { selectedSideChatId: existing.id });
                client.setDraftText(existing.id, text);
            } else {
                void runAction(async () => {
                    const created = await client.sessions.createSideChat({ sessionId: session.id });
                    client.setSheetState(session.id, { selectedSideChatId: created.id });
                    client.setDraftText(created.id, text);
                });
            }
        },
        [client, runAction, session, state.server.threads],
    );

    if (!session || !activeThread) {
        const headline =
            selectedProject && !selectedProject.isScratch
                ? t("What would you like to build in {name}?", { name: selectedProject.name })
                : t("What would you like to build?");
        return (
            <div className={chatStyles.chatRoot}>
                <ChatHeader sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} />
                <div className={shellStyles.launchpadView} data-testid="launchpad-view">
                    <div className={shellStyles.launchpadContainer}>
                        <h1 className={shellStyles.launchpadHeadline}>{headline}</h1>
                        {projects.length > 1 && (
                            <div className={shellStyles.launchpadProjectRow}>
                                {projects.map((pr) => {
                                    const active = pr.id === selectedProject?.id;
                                    return (
                                        <button
                                            key={pr.id}
                                            type="button"
                                            className={`${shellStyles.launchpadProjectPill}${active ? ` ${shellStyles.launchpadProjectPillActive}` : ""}`}
                                            onClick={() =>
                                                client.setNewThreadIntent({
                                                    ...newThreadIntent,
                                                    projectId: pr.id,
                                                })
                                            }
                                        >
                                            <Monogram name={pr.name} seed={pr.id || pr.name} />
                                            <span>{pr.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                        <Composer mode="launchpad" launchpadProjectId={selectedProject?.id} />
                        <div className={shellStyles.launchpadActionsRow}>
                            <Btn
                                variant="ghost"
                                testId="launchpad-scratch-cta"
                                icon={<SparklesIcon size={12} />}
                                onClick={handleStartScratch}
                            >
                                {t("Or start without a project")}
                            </Btn>
                            <Btn
                                variant="ghost"
                                testId="launchpad-parallel-cta"
                                icon={<UsersIcon size={12} />}
                                onClick={() =>
                                    openNewThread({
                                        mode: "session",
                                        parallel: true,
                                        ...(selectedProject?.id
                                            ? { projectId: selectedProject.id }
                                            : {}),
                                    })
                                }
                            >
                                {t("Multi-model parallel")}
                            </Btn>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    const isSubagentView = activeThread.id !== session.activeThreadId;
    const sheetState = state.ui.sheetBySession[session.id];
    const sideChatSheetOpen = Boolean(sheetState?.open && sheetState.activeTab === "side-chat");
    const detailsOpen = state.ui.overlay === "session_details";
    const childSideChats = Object.values(state.server.threads)
        .filter((th) => th.sessionId === session.id && th.role === "sidechat")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return (
        <div className={chatStyles.chatRoot}>
            <ChatHeader
                sessionId={session.id}
                threadId={activeThread.id}
                sidebarOpen={sidebarOpen}
                onToggleSidebar={onToggleSidebar}
                terminalOpen={terminalOpen}
                onToggleTerminal={onToggleTerminal}
            />
            {childSideChats.length > 0 && !sideChatSheetOpen && (
                <div className={shellStyles.sideChatsBar} data-testid="side-chats-bar">
                    <span className={shellStyles.sideChatsLabel}>{t("Side chats:")}</span>
                    {childSideChats.map((sc, idx) => (
                        <button
                            key={sc.id}
                            type="button"
                            className={shellStyles.sideChatChip}
                            onClick={() => {
                                client.setSheetState(session.id, { selectedSideChatId: sc.id });
                                client.openSheetPanel(session.id, "side-chat");
                            }}
                        >
                            <MessageSquareIcon size={11} />
                            <span>{sc.displayName || `${t("Side Chat")} #${idx + 1}`}</span>
                        </button>
                    ))}
                </div>
            )}
            <ThreadPane
                sessionId={session.id}
                threadId={activeThread.id}
                surface={isSubagentView ? "subagent" : "main"}
                paneId="main"
                findOpen={findOpen}
                onCloseFind={() => {
                    client.setFindQuery(undefined, "main");
                    onSetFindOpen(false);
                }}
                onAskInSideChat={handleAskInSideChat}
                onOpenSubagents={(subId) => {
                    client.openSheetPanel(session.id, "subagents");
                    if (subId) client.setSheetState(session.id, { selectedSubagentId: subId });
                }}
            />
            {terminalOpen && (
                <div
                    className={inspectorStyles.terminalDrawer}
                    style={{ height: terminalHeight }}
                    data-testid="terminal-drawer"
                >
                    <div
                        className={inspectorStyles.terminalResizeHandle}
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={t("Resize terminal drawer")}
                        onPointerDown={onStartTerminalResize}
                    />
                    <EdgeTerminalTab
                        sessionId={session.id}
                        threadId={activeThread.id}
                        visible
                        onClose={onToggleTerminal}
                    />
                </div>
            )}
            {detailsOpen && (
                <SessionDetailsCard
                    sessionId={session.id}
                    threadId={activeThread.id}
                    onClose={() => client.setOverlay("none")}
                />
            )}
        </div>
    );
}
