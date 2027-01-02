import {
    selectActiveSession,
    selectActiveThread,
    selectSessionThreads,
} from "@portable-devshell/harness-client-runtime";
import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type PointerEvent as ReactPointerEvent,
} from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { collectDriverModels, pickBestDefaultDriver } from "../../lib/format.js";
import chatStyles from "../../styles/Chat.module.css";
import shellStyles from "../../styles/Shell.module.css";
import { MessageSquareIcon, SparklesIcon, UsersIcon } from "../ui/Icons.js";
import { Btn, Monogram } from "../ui/Primitives.js";
import { ChatHeader } from "./ChatHeader.js";
import { Composer } from "./Composer.js";
import { ThreadPane } from "./ThreadPane.js";

const EdgeTerminalTab = lazy(() =>
    import("../inspector/EdgeTerminalTab.js").then((m) => ({ default: m.EdgeTerminalTab })),
);
const SessionDetailsCard = lazy(() =>
    import("./SessionDetailsCard.js").then((m) => ({ default: m.SessionDetailsCard })),
);

export interface ChatViewProps {
    readonly sidebarOpen: boolean;
    readonly onToggleSidebar: () => void;
    readonly findOpen: boolean;
    readonly onSetFindOpen: (open: boolean) => void;
    readonly terminalOpen?: boolean;
    readonly terminalHeight?: number;
    readonly onToggleTerminal?: () => void;
    readonly onOpenTerminal?: () => void;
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
    onOpenTerminal,
    onStartTerminalResize,
}: ChatViewProps) {
    const { client, openNewThread } = useHarnessClient();
    const {
        session,
        activeThreadId,
        activeSessionUnread,
        projectsObj,
        newThreadIntent,
        sideChatSheetOpen,
        detailsOpen,
        childSideChats,
    } = useHarnessSelector(
        (s) => {
            const sess = selectActiveSession(s);
            const thr = selectActiveThread(s);
            const sheet = sess ? s.ui.sheetBySession[sess.id] : undefined;
            const sideChats = sess
                ? selectSessionThreads(s, sess.id)
                      .filter((th) => th.role === "sidechat")
                      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                : [];
            return {
                session: sess,
                activeThreadId: thr?.id,
                activeSessionUnread: sess ? Boolean(s.server.inbox[sess.id]?.unread) : false,
                projectsObj: s.server.projects,
                newThreadIntent: s.ui.newThreadIntent,
                sideChatSheetOpen: Boolean(sheet?.open && sheet.activeTab === "side-chat"),
                detailsOpen: s.ui.overlay === "session_details",
                childSideChats: sideChats,
            };
        },
        (a, b) =>
            a.session?.id === b.session?.id &&
            a.session?.activeThreadId === b.session?.activeThreadId &&
            a.activeThreadId === b.activeThreadId &&
            a.activeSessionUnread === b.activeSessionUnread &&
            a.projectsObj === b.projectsObj &&
            a.newThreadIntent === b.newThreadIntent &&
            a.sideChatSheetOpen === b.sideChatSheetOpen &&
            a.detailsOpen === b.detailsOpen &&
            a.childSideChats.length === b.childSideChats.length &&
            a.childSideChats.every(
                (th, i) =>
                    th.id === b.childSideChats[i]?.id &&
                    th.displayName === b.childSideChats[i]?.displayName,
            ),
    );
    const { t } = useI18n();
    const runAction = useRunAction();

    const [terminalMounted, setTerminalMounted] = useState(terminalOpen);
    useEffect(() => {
        if (terminalOpen) setTerminalMounted(true);
    }, [terminalOpen]);

    const prevSessionIdRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (!session || session.id === prevSessionIdRef.current) return;
        prevSessionIdRef.current = session.id;
        if (activeSessionUnread) {
            void client.inbox.markUnread({ sessionId: session.id, unread: false }).catch(() => {});
        }
    }, [activeSessionUnread, client.inbox, session]);

    const projects = useMemo(
        () =>
            Object.values(projectsObj).sort(
                (a, b) =>
                    Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)) ||
                    a.createdAt.localeCompare(b.createdAt),
            ),
        [projectsObj],
    );

    const selectedProject = useMemo(
        () => projects.find((p) => p.id === newThreadIntent.projectId) ?? projects[0],
        [projects, newThreadIntent.projectId],
    );

    const handleStartScratch = useCallback(() => {
        void runAction(async () => {
            const { drivers, settings } = client.store.getState().server;
            const enabled = Object.values(drivers).filter((d) => d.enabled);
            const drv =
                (settings.defaultDriverInstanceId
                    ? drivers[settings.defaultDriverInstanceId]
                    : undefined) ?? pickBestDefaultDriver(enabled);
            const model = drv?.defaultModel ?? collectDriverModels(drv)[0]?.id;
            const scratch = await client.projects.openScratch();
            const created = await client.sessions.create({
                projectId: scratch.id,
                ...(drv?.id ? { driverInstanceId: drv.id } : {}),
                ...(model ? { model } : {}),
                executionMode: settings.defaultExecutionMode,
                approvalProfile: settings.defaultApprovalProfile,
            });
            client.navigate({
                view: "chat",
                sessionId: created.session.id,
                threadId: created.thread.id,
            });
        });
    }, [client, runAction]);

    const handleAskInSideChat = useCallback(
        (text: string) => {
            if (!session) return;
            client.openSheetPanel(session.id, "side-chat");
            const existing = selectSessionThreads(client.store.getState(), session.id)
                .filter((th) => th.role === "sidechat")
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
        [client, runAction, session],
    );

    if (!session || !activeThreadId) {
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
                        <Composer
                            mode="launchpad"
                            launchpadProjectId={selectedProject?.id}
                            onOpenTerminal={onOpenTerminal}
                        />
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

    const isSubagentView = activeThreadId !== session.activeThreadId;

    return (
        <div className={chatStyles.chatRoot}>
            <ChatHeader
                sessionId={session.id}
                threadId={activeThreadId}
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
                threadId={activeThreadId}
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
                onOpenTerminal={onOpenTerminal}
            />
            {terminalMounted && (
                <div
                    className={chatStyles.terminalDrawer}
                    style={{ height: terminalHeight, ...(terminalOpen ? {} : { display: "none" }) }}
                    hidden={!terminalOpen}
                    data-testid="terminal-drawer"
                >
                    <div
                        className={chatStyles.terminalResizeHandle}
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={t("Resize terminal drawer")}
                        onPointerDown={onStartTerminalResize}
                    />
                    <Suspense fallback={null}>
                        <EdgeTerminalTab
                            sessionId={session.id}
                            threadId={activeThreadId}
                            visible={terminalOpen}
                            onClose={onToggleTerminal}
                        />
                    </Suspense>
                </div>
            )}
            {detailsOpen && (
                <Suspense fallback={null}>
                    <SessionDetailsCard
                        sessionId={session.id}
                        threadId={activeThreadId}
                        onClose={() => client.setOverlay("none")}
                    />
                </Suspense>
            )}
        </div>
    );
}
