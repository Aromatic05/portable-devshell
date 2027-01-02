import type { BotTestResult } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { buildApprovalProfileOptions, collectDriverModels } from "../../lib/format.js";
import overlays from "../../styles/Overlays.module.css";
import shell from "../../styles/Shell.module.css";
import { Dialog } from "../ui/Dialog.js";
import { MessageSquareIcon, TrashIcon } from "../ui/Icons.js";
import { Btn, ConfirmButton, type SelectMenuOption } from "../ui/Primitives.js";
import { BotChannelTabs, CHANNEL_SEARCH_INDEX } from "./BotChannelTabs.js";
import {
    botToDraft,
    buildChannelConfig,
    buildSessionPolicy,
    cfgList,
    EMPTY_CHANNEL_DRAFT,
    EMPTY_SESSION_DRAFT,
    getReplyModeOptions,
    isGroupChat,
    normalizeChannelTab,
    normalizeSessionTab,
    openSessionChat,
    platformLabel,
    sessionToDraft,
    type BotConfigIntent,
    type ChannelDraft,
    type ChannelSubTab,
    type SessionDraft,
    type SessionSubTab,
} from "./botConfigUtils.js";
import { BotSessionTabs, SESSION_SEARCH_INDEX } from "./BotSessionTabs.js";
import {
    BotsSettingsChrome,
    type SettingsSearchEntry,
    type SettingsTabDef,
} from "./BotsSettingsChrome.js";
import { useChannelState } from "./useChannelState.js";

export type { BotConfigIntent };

export function BotConfigModal({
    intent,
    onClose,
}: {
    readonly intent: BotConfigIntent;
    readonly onClose: () => void;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const slice = useHarnessSelector(
        (st) => ({
            projects: st.server.projects,
            drivers: st.server.drivers,
            sessions: st.server.sessions,
            threads: st.server.threads,
            channelRevision: st.server.channelRevision,
        }),
        shallowEqual,
    );

    const ch = useChannelState({
        includeEndpointInfo: true,
        activeBotId: intent.kind === "channel" ? intent.id : null,
        channelRevision: slice.channelRevision,
    });
    const { reloadChannelState, loadOutbox, loadAccessState, resetBotDetails } = ch;

    const [sessTab, setSessTab] = useState<SessionSubTab>(normalizeSessionTab(intent.subTab));
    const [chanTab, setChanTab] = useState<ChannelSubTab>(normalizeChannelTab(intent.subTab));
    const [sessDraft, setSessDraft] = useState<SessionDraft>(EMPTY_SESSION_DRAFT);
    const [sessBaseline, setSessBaseline] = useState<SessionDraft>(EMPTY_SESSION_DRAFT);
    const [chanDraft, setChanDraft] = useState<ChannelDraft>(EMPTY_CHANNEL_DRAFT);
    const [chanBaseline, setChanBaseline] = useState<ChannelDraft>(EMPTY_CHANNEL_DRAFT);
    const [testResult, setTestResult] = useState<BotTestResult | null>(null);
    const [testing, setTesting] = useState(false);
    const [savedNotice, setSavedNotice] = useState(false);
    const [navStack, setNavStack] = useState<readonly BotConfigIntent[]>([]);
    const navStackRef = useRef(navStack);
    navStackRef.current = navStack;
    const internalNavRef = useRef(false);

    const patchSess = useCallback((patch: Partial<SessionDraft>) => {
        setSavedNotice(false);
        setSessDraft((p) => ({ ...p, ...patch }));
    }, []);
    const patchChan = useCallback((patch: Partial<ChannelDraft>) => {
        setSavedNotice(false);
        setChanDraft((p) => ({ ...p, ...patch }));
    }, []);

    const navigateIntent = useCallback(
        (next: BotConfigIntent) => {
            const current: BotConfigIntent = {
                kind: intent.kind,
                id: intent.id,
                subTab: intent.kind === "session" ? sessTab : chanTab,
            };
            internalNavRef.current = true;
            setNavStack((prev) => [...prev.slice(-7), current]);
            client.setBotsIntent(next);
        },
        [client, intent.kind, intent.id, sessTab, chanTab],
    );

    const goBackIntent = useCallback(() => {
        const stack = navStackRef.current;
        if (stack.length === 0) return;
        internalNavRef.current = true;
        setNavStack(stack.slice(0, -1));
        client.setBotsIntent(stack[stack.length - 1]!);
    }, [client]);

    const projects = useMemo(
        () => Object.values(slice.projects).filter((p) => !p.isScratch),
        [slice.projects],
    );
    const drivers = useMemo(
        () => Object.values(slice.drivers).filter((d) => d.enabled),
        [slice.drivers],
    );
    const aliveSessions = useMemo(
        () =>
            Object.values(slice.sessions)
                .filter((s) => s.lifecycle === "alive")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        [slice.sessions],
    );
    const sessionTitles = useMemo(
        () => Object.fromEntries(aliveSessions.map((s) => [s.id, s.title])),
        [aliveSessions],
    );

    // Sync modal tabs & hydrate drafts whenever intent changes
    useEffect(() => {
        let alive = true;
        if (internalNavRef.current) internalNavRef.current = false;
        else setNavStack([]);
        setSavedNotice(false);
        setTestResult(null);

        if (intent.kind === "session") {
            setSessTab(normalizeSessionTab(intent.subTab));
            if (intent.id === null) {
                const d = { ...EMPTY_SESSION_DRAFT, driverId: drivers[0]?.id ?? "" };
                setSessDraft(d);
                setSessBaseline(d);
                void reloadChannelState();
                return () => {
                    alive = false;
                };
            }
            const sid = intent.id;
            void Promise.all([
                reloadChannelState(),
                client.channels.getPersona({ sessionId: sid }).catch(() => null),
            ]).then(([{ nextBindings }, persona]) => {
                if (!alive) return;
                const sess = slice.sessions[sid];
                if (!sess) return;
                const draft = sessionToDraft(
                    sess,
                    slice.projects[sess.projectId],
                    sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined,
                    persona,
                    nextBindings,
                );
                setSessDraft(draft);
                setSessBaseline(draft);
            });
        } else {
            setChanTab(normalizeChannelTab(intent.subTab));
            if (intent.id === null) {
                setChanDraft(EMPTY_CHANNEL_DRAFT);
                setChanBaseline(EMPTY_CHANNEL_DRAFT);
                resetBotDetails();
                void reloadChannelState();
                return () => {
                    alive = false;
                };
            }
            const bid = intent.id;
            void Promise.all([reloadChannelState(), loadOutbox(bid), loadAccessState(bid)]).then(
                ([{ nextBots }]) => {
                    if (!alive) return;
                    const found = nextBots.find((b) => b.id === bid);
                    if (found) {
                        const d = botToDraft(found);
                        setChanDraft(d);
                        setChanBaseline(d);
                    }
                },
            );
        }
        return () => {
            alive = false;
        };
    }, [intent.kind, intent.id, intent.subTab]);

    const editingChannel =
        intent.kind === "channel" && intent.id ? ch.botById.get(intent.id) : undefined;
    const editingSession =
        intent.kind === "session" && intent.id ? slice.sessions[intent.id] : undefined;

    const sessDirty = useMemo(
        () => JSON.stringify(sessDraft) !== JSON.stringify(sessBaseline),
        [sessDraft, sessBaseline],
    );
    const chanDirty = useMemo(
        () => JSON.stringify(chanDraft) !== JSON.stringify(chanBaseline),
        [chanDraft, chanBaseline],
    );

    // Sync server-mutated channel fields (e.g. allowPairing / groupPolicy) when form is clean
    useEffect(() => {
        if (!editingChannel || chanDirty) return;
        const effAllowPairing =
            typeof editingChannel.config.allowPairing === "boolean"
                ? editingChannel.config.allowPairing
                : !(
                      ch.principals.some(
                          (p) => p.botId === editingChannel.id && p.role === "owner" && p.enabled,
                      ) || cfgList(editingChannel.config, "ownerUserIds").length > 0
                  );
        const next = { ...botToDraft(editingChannel), allowPairing: effAllowPairing };
        setChanDraft(next);
        setChanBaseline(next);
    }, [editingChannel, ch.principals, chanDirty]);

    const openChatAndClose = (sessionId: string) =>
        openSessionChat(client, slice.sessions[sessionId], onClose);

    const saveSession = () => {
        const name = sessDraft.name.trim();
        if (!name) return;
        const policy = buildSessionPolicy(sessDraft);
        void run(async () => {
            if (intent.id === null) {
                const projectId =
                    sessDraft.toolProfile !== "none" && sessDraft.projectId
                        ? sessDraft.projectId
                        : (await client.projects.openScratch()).id;
                const { session } = await client.sessions.create({
                    projectId,
                    title: name,
                    ...(sessDraft.driverId ? { driverInstanceId: sessDraft.driverId } : {}),
                    ...(sessDraft.model ? { model: sessDraft.model } : {}),
                    approvalProfile: sessDraft.approval,
                });
                await client.channels.setPersona({
                    sessionId: session.id,
                    name,
                    ...(sessDraft.prompt.trim() ? { systemPrompt: sessDraft.prompt.trim() } : {}),
                    policy,
                });
                setSessBaseline(sessDraft);
                setSavedNotice(true);
                client.setBotsIntent({ kind: "session", id: session.id, subTab: sessTab });
                return;
            }
            const sess = slice.sessions[intent.id];
            if (!sess) return;
            const proj = slice.projects[sess.projectId];
            const thread = sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined;
            if (name !== sess.title)
                await client.sessions.update({ sessionId: sess.id, title: name });
            const curProjectId = proj?.isScratch ? "" : sess.projectId;
            const targetProjectId = sessDraft.toolProfile === "none" ? "" : sessDraft.projectId;
            if (targetProjectId !== curProjectId) {
                const nextProjectId = targetProjectId || (await client.projects.openScratch()).id;
                await client.sessions.moveProject({ sessionId: sess.id, projectId: nextProjectId });
            }
            if (sessDraft.driverId && sessDraft.driverId !== thread?.driverInstanceId) {
                await client.sessions.switchDriver({
                    sessionId: sess.id,
                    targetDriverInstanceId: sessDraft.driverId,
                    ...(sessDraft.model ? { targetModel: sessDraft.model } : {}),
                });
            }
            const curApproval =
                thread?.backing.kind === "owned" ? thread.backing.approvalProfile : undefined;
            if (
                thread &&
                (sessDraft.model !== (thread.model ?? "") || sessDraft.approval !== curApproval)
            ) {
                await client.threads.setConfig({
                    threadId: thread.id,
                    ...(sessDraft.model ? { model: sessDraft.model } : {}),
                    approvalProfile: sessDraft.approval,
                });
            }
            await client.channels.setPersona({
                sessionId: sess.id,
                name,
                systemPrompt: sessDraft.prompt.trim(),
                policy,
            });
            setSessBaseline(sessDraft);
            setSavedNotice(true);
        });
    };

    const saveChannel = () => {
        const name = chanDraft.name.trim();
        if (!name) return;
        void run(async () => {
            const config = buildChannelConfig(
                chanDraft,
                intent.id ? ch.botById.get(intent.id)?.config : undefined,
            );
            const cleared = { ...chanDraft, token: "", secret: "", accessToken: "", sttApiKey: "" };
            let createdId: string | null = null;
            if (intent.id === null) {
                const created = await client.channels.createBot({
                    name,
                    platform: chanDraft.platform,
                    enabled: chanDraft.enabled,
                    config,
                });
                createdId = created.id;
            } else {
                await client.channels.updateBot({
                    botId: intent.id,
                    name,
                    enabled: chanDraft.enabled,
                    config,
                });
            }
            await reloadChannelState();
            setChanDraft(cleared);
            setChanBaseline(cleared);
            setSavedNotice(true);
            if (createdId)
                client.setBotsIntent({ kind: "channel", id: createdId, subTab: chanTab });
        });
    };

    const testChannel = (botId: string) => {
        setTesting(true);
        setTestResult(null);
        void run(async () => {
            try {
                setTestResult(await client.channels.testBot({ botId }));
                await reloadChannelState();
            } finally {
                setTesting(false);
            }
        });
    };

    const selectedDriver = useMemo(
        () => drivers.find((d) => d.id === sessDraft.driverId),
        [drivers, sessDraft.driverId],
    );
    const modelOptions = useMemo<SelectMenuOption<string>[]>(
        () => [
            { value: "", label: t("Driver default") },
            ...collectDriverModels(selectedDriver).map((m) => ({
                value: m.id,
                label: m.name?.trim() || m.id,
            })),
        ],
        [selectedDriver, t],
    );
    const projectOptions = useMemo<SelectMenuOption<string>[]>(
        () => [
            { value: "", label: t("Auto (Scratch)") },
            ...projects.map((p) => ({ value: p.id, label: p.name })),
        ],
        [projects, t],
    );
    const driverOptions = useMemo<SelectMenuOption<string>[]>(
        () => drivers.map((d) => ({ value: d.id, label: d.name })),
        [drivers],
    );
    const approvalOptions = useMemo(
        () => buildApprovalProfileOptions(t, { style: "recommended" }),
        [t],
    );
    const sessionChoices = useMemo<SelectMenuOption<string>[]>(
        () =>
            aliveSessions.map((s) => {
                const p = slice.projects[s.projectId];
                const suffix = p ? (p.isScratch ? "Scratch" : p.name) : "";
                return { value: s.id, label: suffix ? `${s.title} (${suffix})` : s.title };
            }),
        [aliveSessions, slice.projects],
    );
    const defaultSessionOptions = useMemo<SelectMenuOption<string>[]>(
        () => [{ value: "", label: t("Auto-create new session") }, ...sessionChoices],
        [sessionChoices, t],
    );
    const replyModeOptions = useMemo(() => getReplyModeOptions(t), [t]);

    const channelPairings = useMemo(
        () => (editingChannel ? ch.allPairings.filter((p) => p.botId === editingChannel.id) : []),
        [ch.allPairings, editingChannel],
    );
    const channelBindings = useMemo(
        () => (editingChannel ? ch.bindings.filter((b) => b.botId === editingChannel.id) : []),
        [ch.bindings, editingChannel],
    );
    const sessionBindings = useMemo(
        () => (editingSession ? ch.bindings.filter((b) => b.sessionId === editingSession.id) : []),
        [ch.bindings, editingSession],
    );
    const sessionTriggersCount = useMemo(
        () =>
            editingSession
                ? ch.triggers.filter((tr) => tr.sessionId === editingSession.id).length
                : 0,
        [ch.triggers, editingSession],
    );

    const sessionTabs = useMemo<readonly SettingsTabDef<SessionSubTab>[]>(
        () => [
            { id: "overview", label: t("Overview & Persona") },
            ...(editingSession ? [{ id: "memory" as const, label: t("Session Memory") }] : []),
            { id: "capabilities", label: t("Capabilities & Queue") },
            ...(editingSession
                ? [
                      {
                          id: "bindings" as const,
                          label: t("Bound Channels"),
                          badge: sessionBindings.length,
                      },
                      {
                          id: "triggers" as const,
                          label: t("Scheduled Triggers"),
                          badge: sessionTriggersCount,
                      },
                  ]
                : []),
        ],
        [t, editingSession, sessionBindings.length, sessionTriggersCount],
    );

    const channelTabs = useMemo<readonly SettingsTabDef<ChannelSubTab>[]>(
        () => [
            { id: "connection", label: t("Connection & Security") },
            ...(editingChannel
                ? [
                      {
                          id: "chats" as const,
                          label: t("Groups & Friends"),
                          badge: channelBindings.length,
                      },
                      {
                          id: "access" as const,
                          label: t("People & Access"),
                          badge: channelPairings.length || undefined,
                      },
                      { id: "limits" as const, label: t("Quotas & Voice STT") },
                      { id: "logs" as const, label: t("Audit & Outbox") },
                  ]
                : []),
        ],
        [t, editingChannel, channelBindings.length, channelPairings.length],
    );

    const editingSessionProject = editingSession
        ? slice.projects[editingSession.projectId]
        : undefined;
    const hasGroupBind = sessionBindings.some(
        (b) => b.enabled && (isGroupChat(b.chatType) || b.chatType === "unknown"),
    );
    const memoryProjectName =
        hasGroupBind || !editingSessionProject || editingSessionProject.isScratch
            ? undefined
            : editingSessionProject.name;

    const modalTitle =
        intent.kind === "session"
            ? editingSession
                ? `${t("Bot Settings")} · ${editingSession.title}`
                : t("New Session")
            : editingChannel
              ? `${platformLabel(editingChannel.platform)} · ${editingChannel.name}`
              : t("New Channel");

    const isSession = intent.kind === "session";
    type AnySubTab = SessionSubTab | ChannelSubTab;
    const isEditing = isSession ? Boolean(editingSession) : Boolean(editingChannel);
    const isDirty = isSession ? sessDirty : chanDirty;
    const canSave = Boolean((isSession ? sessDraft.name : chanDraft.name).trim());
    const headerActions = isSession
        ? editingSession && (
              <Btn
                  variant="secondary"
                  size="xs"
                  icon={<MessageSquareIcon size={12} />}
                  onClick={() => openChatAndClose(editingSession.id)}
              >
                  {t("Open Chat")}
              </Btn>
          )
        : editingChannel && (
              <Btn
                  variant="secondary"
                  size="xs"
                  disabled={testing}
                  onClick={() => testChannel(editingChannel.id)}
              >
                  {t(testing ? "Testing..." : "Test Connection")}
              </Btn>
          );
    const footer = (
        <>
            <div className={shell.botsInlineRow}>
                <Btn
                    variant="primary"
                    size="sm"
                    disabled={!canSave}
                    onClick={isSession ? saveSession : saveChannel}
                >
                    {t(isEditing ? "Save" : "Create")}
                </Btn>
                {isDirty && <span className={shell.botsUnsaved}>{t("Unsaved changes")}</span>}
                {savedNotice && !isDirty && <span className={shell.botsSaved}>{t("Saved")}</span>}
            </div>
            {isEditing && (
                <ConfirmButton
                    variant="danger"
                    size="xs"
                    icon={<TrashIcon size={12} />}
                    label={t(isSession ? "Delete Session" : "Delete Channel")}
                    onConfirm={() =>
                        void run(async () => {
                            if (isSession && editingSession) {
                                await client.sessions.delete({ sessionId: editingSession.id });
                            } else if (editingChannel) {
                                await client.channels.deleteBot({ botId: editingChannel.id });
                            }
                            onClose();
                        })
                    }
                />
            )}
        </>
    );

    return (
        <Dialog
            open
            bare
            size="xl"
            title={modalTitle}
            onClose={onClose}
            className={overlays.settingsDialog}
            testId="bot-config-modal"
        >
            <BotsSettingsChrome<AnySubTab>
                key={
                    isSession
                        ? (editingSession?.id ?? "new-session")
                        : (editingChannel?.id ?? "new-channel")
                }
                title={modalTitle}
                headerActions={headerActions}
                tabs={
                    (isSession ? sessionTabs : channelTabs) as readonly SettingsTabDef<AnySubTab>[]
                }
                activeTab={isSession ? sessTab : chanTab}
                onSelectTab={(next) =>
                    isSession
                        ? setSessTab(next as SessionSubTab)
                        : setChanTab(next as ChannelSubTab)
                }
                searchIndex={
                    (isSession
                        ? SESSION_SEARCH_INDEX
                        : CHANNEL_SEARCH_INDEX) as readonly SettingsSearchEntry<AnySubTab>[]
                }
                searchPlaceholder={t(
                    isSession ? "Search session settings..." : "Search channel settings...",
                )}
                onBack={navStack.length > 0 ? goBackIntent : undefined}
                onClose={onClose}
                footer={footer}
            >
                {isSession ? (
                    <BotSessionTabs
                        tab={sessTab}
                        draft={sessDraft}
                        patchDraft={patchSess}
                        syncAllowProjectMemory={(next) => {
                            setSessDraft((p) => ({ ...p, allowProjectMemory: next }));
                            setSessBaseline((p) => ({ ...p, allowProjectMemory: next }));
                        }}
                        editingSession={editingSession}
                        projectName={memoryProjectName}
                        bots={ch.bots}
                        botById={ch.botById}
                        profiles={ch.profiles}
                        sessionBindings={sessionBindings}
                        driverOptions={driverOptions}
                        modelOptions={modelOptions}
                        approvalOptions={approvalOptions}
                        projectOptions={projectOptions}
                        sessionChoices={sessionChoices}
                        replyModeOptions={replyModeOptions}
                        onReloadChannels={reloadChannelState}
                        onOpenChannel={navigateIntent}
                    />
                ) : (
                    <BotChannelTabs
                        tab={chanTab}
                        draft={chanDraft}
                        patchDraft={patchChan}
                        syncAllowPairing={(allow) => {
                            setChanDraft((p) => ({ ...p, allowPairing: allow }));
                            setChanBaseline((p) => ({ ...p, allowPairing: allow }));
                        }}
                        editingChannel={editingChannel}
                        bots={ch.bots}
                        endpointInfo={ch.endpointInfo}
                        channelRevision={slice.channelRevision}
                        testResult={testResult}
                        channelBindings={channelBindings}
                        channelPairings={channelPairings}
                        principals={ch.principals}
                        profiles={ch.profiles}
                        sessionChoices={sessionChoices}
                        sessionTitles={sessionTitles}
                        defaultSessionOptions={defaultSessionOptions}
                        replyModeOptions={replyModeOptions}
                        accessLoading={ch.accessLoading}
                        outbox={ch.outbox}
                        outboxLoading={ch.outboxLoading}
                        outboxError={ch.outboxError}
                        onReloadChannels={reloadChannelState}
                        onReloadAccess={loadAccessState}
                        onReloadOutbox={loadOutbox}
                        onOpenSession={navigateIntent}
                        onOpenChat={openChatAndClose}
                    />
                )}
            </BotsSettingsChrome>
        </Dialog>
    );
}
