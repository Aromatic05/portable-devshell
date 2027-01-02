import { resolveHttpUrl } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    BotPlatform,
    BotRecord,
    BotTestResult,
    ChannelBinding,
    JsonObject,
    SessionPersona,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import type { EndpointConfig } from "../../lib/endpoint.js";
import {
    collectDriverModels,
    formatApprovalProfileLabel,
    resolveFriendlyModelLabel,
} from "../../lib/format.js";
import shell from "../../styles/Shell.module.css";
import {
    ArrowLeftIcon,
    ChevronRightIcon,
    MessageSquareIcon,
    PanelLeftIcon,
    PlusIcon,
    TrashIcon,
} from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    CopyButton,
    Dot,
    Field,
    IconBtn,
    Input,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
    type SelectMenuOption,
} from "../ui/Primitives.js";

type DetailTarget =
    | { readonly kind: "session"; readonly id: string | null }
    | { readonly kind: "channel"; readonly id: string | null };

interface SessionDraft {
    readonly name: string;
    readonly projectId: string;
    readonly driverId: string;
    readonly model: string;
    readonly approval: ApprovalProfile;
    readonly prompt: string;
}

interface ChannelDraft {
    readonly name: string;
    readonly platform: BotPlatform;
    readonly token: string;
    readonly apiBaseUrl: string;
    readonly outboundUrl: string;
    readonly secret: string;
    readonly sessionId: string;
    readonly enabled: boolean;
}

const EMPTY_SESSION_DRAFT: SessionDraft = {
    name: "",
    projectId: "",
    driverId: "",
    model: "",
    approval: "auto",
    prompt: "",
};

const EMPTY_CHANNEL_DRAFT: ChannelDraft = {
    name: "",
    platform: "telegram",
    token: "",
    apiBaseUrl: "",
    outboundUrl: "",
    secret: "",
    sessionId: "",
    enabled: true,
};

function cfgStr(cfg: JsonObject | undefined, ...keys: string[]): string {
    for (const k of keys) {
        const v = cfg?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
}

function buildWebhookUrl(endpoint: EndpointConfig, id: string): string {
    return resolveHttpUrl(
        endpoint.baseUrl,
        `/api/webhooks/${encodeURIComponent(id)}`,
        endpoint.basePath,
    );
}

function botDotStatus(bot: BotRecord): string {
    if (!bot.enabled) return "idle";
    if (bot.status === "error" || bot.lastError) return "error";
    if (bot.status === "unconfigured") return "warn";
    return "ok";
}

function platformLabel(platform: BotPlatform): string {
    return platform === "telegram" ? "Telegram" : "Webhook";
}

function boundSessionIdOf(bot: BotRecord, bindings: readonly ChannelBinding[]): string {
    return (
        cfgStr(bot.config, "sessionId", "defaultSessionId") ||
        bindings.find((b) => b.botId === bot.id)?.sessionId ||
        ""
    );
}

export function BotsView({
    sidebarOpen,
    onToggleSidebar,
}: { readonly sidebarOpen?: boolean; readonly onToggleSidebar?: () => void } = {}) {
    const { client, endpoint } = useHarnessClient();
    const slice = useHarnessSelector(
        (st) => ({
            activeTab: st.ui.botsTab,
            projects: st.server.projects,
            drivers: st.server.drivers,
            sessions: st.server.sessions,
            threads: st.server.threads,
        }),
        (a, b) =>
            a.activeTab === b.activeTab &&
            a.projects === b.projects &&
            a.drivers === b.drivers &&
            a.sessions === b.sessions &&
            a.threads === b.threads,
    );
    const { t } = useI18n();
    const run = useRunAction();

    const [bots, setBots] = useState<readonly BotRecord[]>([]);
    const [bindings, setBindings] = useState<readonly ChannelBinding[]>([]);
    const [triggers, setTriggers] = useState<readonly TriggerRecord[]>([]);
    const [personas, setPersonas] = useState<Record<string, SessionPersona>>({});
    const [detail, setDetail] = useState<DetailTarget | null>(null);
    const [sessDraft, setSessDraft] = useState<SessionDraft>(EMPTY_SESSION_DRAFT);
    const [chanDraft, setChanDraft] = useState<ChannelDraft>(EMPTY_CHANNEL_DRAFT);
    const [testResult, setTestResult] = useState<BotTestResult | null>(null);
    const [testing, setTesting] = useState(false);
    const [savedNotice, setSavedNotice] = useState(false);

    const activeTab = slice.activeTab;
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
    const sessionIdsKey = useMemo(
        () => Object.keys(slice.sessions).sort().join(","),
        [slice.sessions],
    );

    const reloadChannelState = async () => {
        const [nextBots, nextBindings] = await Promise.all([
            client.channels.listBots().catch(() => [] as BotRecord[]),
            client.channels.listBindings().catch(() => [] as ChannelBinding[]),
        ]);
        setBots(nextBots);
        setBindings(nextBindings);
    };

    useEffect(() => {
        let alive = true;
        const sids = sessionIdsKey ? sessionIdsKey.split(",") : [];
        void Promise.all([
            client.channels.listBots().catch(() => [] as BotRecord[]),
            client.channels.listBindings().catch(() => [] as ChannelBinding[]),
            client.automation.listTriggers().catch(() => [] as TriggerRecord[]),
            Promise.all(
                sids.slice(0, 40).map(async (sessionId) => {
                    const p = await client.channels.getPersona({ sessionId }).catch(() => null);
                    return p ? ([sessionId, p] as const) : undefined;
                }),
            ),
        ]).then(([nextBots, nextBindings, nextTriggers, personaEntries]) => {
            if (!alive) return;
            const nextPersonas: Record<string, SessionPersona> = {};
            for (const entry of personaEntries) if (entry) nextPersonas[entry[0]] = entry[1];
            setBots(nextBots);
            setBindings(nextBindings);
            setTriggers(nextTriggers);
            setPersonas(nextPersonas);
        });
        return () => {
            alive = false;
        };
    }, [client, sessionIdsKey]);

    const botSessions = useMemo(() => {
        const linked = new Set<string>();
        for (const b of bindings) linked.add(b.sessionId);
        for (const tr of triggers) linked.add(tr.sessionId);
        for (const bot of bots) {
            const sid = cfgStr(bot.config, "sessionId", "defaultSessionId");
            if (sid) linked.add(sid);
        }
        return aliveSessions.filter((s) => Boolean(personas[s.id] || linked.has(s.id)));
    }, [aliveSessions, personas, bindings, triggers, bots]);

    const openChat = (sessionId: string) => {
        const sess = slice.sessions[sessionId];
        if (!sess) return;
        client.navigate({
            view: "chat",
            sessionId: sess.id,
            ...(sess.activeThreadId ? { threadId: sess.activeThreadId } : {}),
        });
    };

    const switchTab = (tab: "bots" | "channels") => {
        client.setBotsTab(tab);
        setDetail(null);
        setTestResult(null);
        setSavedNotice(false);
    };

    const openNewSession = () => {
        setSessDraft({
            ...EMPTY_SESSION_DRAFT,
            driverId: drivers[0]?.id ?? "",
        });
        setSavedNotice(false);
        setDetail({ kind: "session", id: null });
    };

    const openEditSession = (sessionId: string) => {
        const sess = slice.sessions[sessionId];
        if (!sess) return;
        const proj = slice.projects[sess.projectId];
        const thread = sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined;
        const persona = personas[sessionId];
        const approval =
            thread?.backing.kind === "owned" ? (thread.backing.approvalProfile ?? "auto") : "auto";
        setSessDraft({
            name: sess.title,
            projectId: proj?.isScratch ? "" : sess.projectId,
            driverId: thread?.driverInstanceId ?? "",
            model: thread?.model ?? "",
            approval,
            prompt: persona?.systemPrompt ?? "",
        });
        setSavedNotice(false);
        setDetail({ kind: "session", id: sessionId });
    };

    const openNewChannel = () => {
        setChanDraft(EMPTY_CHANNEL_DRAFT);
        setTestResult(null);
        setSavedNotice(false);
        setDetail({ kind: "channel", id: null });
    };

    const openEditChannel = (bot: BotRecord) => {
        setChanDraft({
            name: bot.name,
            platform: bot.platform,
            token: "",
            apiBaseUrl: cfgStr(bot.config, "apiBaseUrl", "apiRoot"),
            outboundUrl: cfgStr(bot.config, "url", "webhookUrl", "outboundUrl"),
            secret: "",
            sessionId: boundSessionIdOf(bot, bindings),
            enabled: bot.enabled,
        });
        setTestResult(null);
        setSavedNotice(false);
        setDetail({ kind: "channel", id: bot.id });
    };

    const saveSession = () => {
        const name = sessDraft.name.trim();
        if (!name) return;
        void run(async () => {
            if (!detail || detail.kind !== "session") return;
            if (detail.id === null) {
                const projectId = sessDraft.projectId || (await client.projects.openScratch()).id;
                const { session } = await client.sessions.create({
                    projectId,
                    title: name,
                    ...(sessDraft.driverId ? { driverInstanceId: sessDraft.driverId } : {}),
                    ...(sessDraft.model ? { model: sessDraft.model } : {}),
                    approvalProfile: sessDraft.approval,
                });
                const persona = await client.channels.setPersona({
                    sessionId: session.id,
                    name,
                    ...(sessDraft.prompt.trim() ? { systemPrompt: sessDraft.prompt.trim() } : {}),
                });
                setPersonas((prev) => ({ ...prev, [session.id]: persona }));
                setDetail({ kind: "session", id: session.id });
                setSavedNotice(true);
                return;
            }
            const sess = slice.sessions[detail.id];
            if (!sess) return;
            const proj = slice.projects[sess.projectId];
            const thread = sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined;
            if (name !== sess.title) {
                await client.sessions.update({ sessionId: sess.id, title: name });
            }
            const curProjectId = proj?.isScratch ? "" : sess.projectId;
            if (sessDraft.projectId !== curProjectId) {
                const nextProjectId =
                    sessDraft.projectId || (await client.projects.openScratch()).id;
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
            const persona = await client.channels.setPersona({
                sessionId: sess.id,
                name,
                systemPrompt: sessDraft.prompt.trim(),
            });
            setPersonas((prev) => ({ ...prev, [sess.id]: persona }));
            setSavedNotice(true);
        });
    };

    const deleteSession = (sessionId: string) => {
        void run(async () => {
            await client.sessions.delete({ sessionId });
            setDetail(null);
            await reloadChannelState();
        });
    };

    const buildChannelConfig = (draft: ChannelDraft): JsonObject => {
        const cfg: Record<string, string> = {};
        if (draft.platform === "telegram") {
            if (draft.token.trim()) cfg.botTokenRef = draft.token.trim();
            if (draft.apiBaseUrl.trim()) cfg.apiBaseUrl = draft.apiBaseUrl.trim();
        } else {
            if (draft.outboundUrl.trim()) cfg.url = draft.outboundUrl.trim();
            if (draft.secret.trim()) cfg.secretRef = draft.secret.trim();
        }
        if (draft.sessionId) cfg.sessionId = draft.sessionId;
        return cfg;
    };

    const saveChannel = () => {
        const name = chanDraft.name.trim();
        if (!name || !detail || detail.kind !== "channel") return;
        void run(async () => {
            const config = buildChannelConfig(chanDraft);
            if (detail.id === null) {
                const created = await client.channels.createBot({
                    name,
                    platform: chanDraft.platform,
                    enabled: chanDraft.enabled,
                    config,
                });
                await reloadChannelState();
                setDetail({ kind: "channel", id: created.id });
                setChanDraft((prev) => ({ ...prev, token: "", secret: "" }));
                setSavedNotice(true);
                return;
            }
            await client.channels.updateBot({
                botId: detail.id,
                name,
                enabled: chanDraft.enabled,
                config,
            });
            if (!chanDraft.sessionId) {
                const stale = bindings.filter((b) => b.botId === detail.id);
                await Promise.all(
                    stale.map((b) => client.channels.deleteBinding({ bindingId: b.id })),
                );
            }
            await reloadChannelState();
            setChanDraft((prev) => ({ ...prev, token: "", secret: "" }));
            setSavedNotice(true);
        });
    };

    const unbindChannel = (botId: string) => {
        void run(async () => {
            const nextDraft = { ...chanDraft, sessionId: "" };
            setChanDraft(nextDraft);
            await client.channels.updateBot({
                botId,
                config: buildChannelConfig(nextDraft),
            });
            const stale = bindings.filter((b) => b.botId === botId);
            await Promise.all(stale.map((b) => client.channels.deleteBinding({ bindingId: b.id })));
            await reloadChannelState();
            setSavedNotice(true);
        });
    };

    const toggleChannelEnabled = (bot: BotRecord, enabled: boolean) => {
        void run(async () => {
            await client.channels.updateBot({ botId: bot.id, enabled });
            await reloadChannelState();
        });
    };

    const deleteChannel = (botId: string) => {
        void run(async () => {
            await client.channels.deleteBot({ botId });
            setDetail(null);
            await reloadChannelState();
        });
    };

    const testChannel = (botId: string) => {
        setTesting(true);
        setTestResult(null);
        void run(async () => {
            try {
                const res = await client.channels.testBot({ botId });
                setTestResult(res);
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
    const modelOptions = useMemo<SelectMenuOption<string>[]>(() => {
        const list = collectDriverModels(selectedDriver);
        return [
            { value: "", label: t("Driver default") },
            ...list.map((m) => ({ value: m.id, label: m.name?.trim() || m.id })),
        ];
    }, [selectedDriver, t]);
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
    const approvalOptions = useMemo<SelectMenuOption<ApprovalProfile>[]>(
        () => [
            { value: "auto", label: t("Full Access (default)") },
            { value: "workspace-auto", label: formatApprovalProfileLabel("workspace-auto") },
            { value: "ask", label: formatApprovalProfileLabel("ask") },
            { value: "plan", label: formatApprovalProfileLabel("plan") },
        ],
        [t],
    );
    const sessionOptions = useMemo<SelectMenuOption<string>[]>(
        () => [
            { value: "", label: t("Not bound") },
            ...aliveSessions.map((s) => {
                const p = slice.projects[s.projectId];
                const suffix = p ? (p.isScratch ? "Scratch" : p.name) : "";
                return {
                    value: s.id,
                    label: suffix ? `${s.title} (${suffix})` : s.title,
                };
            }),
        ],
        [aliveSessions, slice.projects, t],
    );

    const editingChannel =
        detail?.kind === "channel" && detail.id ? bots.find((b) => b.id === detail.id) : undefined;
    const editingSession =
        detail?.kind === "session" && detail.id ? slice.sessions[detail.id] : undefined;

    return (
        <div className={shell.botsView} data-testid="bots-view">
            <header className={shell.botsHeader}>
                <div className={shell.botsHeaderLeft}>
                    {onToggleSidebar && !sidebarOpen && (
                        <IconBtn
                            label={t("Open sidebar")}
                            onClick={onToggleSidebar}
                            icon={<PanelLeftIcon size={15} />}
                        />
                    )}
                    <div className={shell.botsTabs} role="tablist" aria-label={t("Bots sections")}>
                        {(
                            [
                                ["bots", "Bot Sessions", botSessions.length],
                                ["channels", "Channels", bots.length],
                            ] as const
                        ).map(([tid, lbl, cnt]) => (
                            <button
                                key={tid}
                                type="button"
                                role="tab"
                                aria-selected={activeTab === tid}
                                data-testid={`bots-tab-${tid === "bots" ? "sessions" : "channels"}`}
                                className={`${shell.botsTab}${activeTab === tid ? ` ${shell.botsTabActive}` : ""}`}
                                onClick={() => switchTab(tid)}
                            >
                                <span>{t(lbl)}</span>
                                <span className={shell.botsTabCount}>{cnt}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className={shell.botsHeaderActions}>
                    <Btn
                        variant="primary"
                        icon={<PlusIcon size={13} />}
                        onClick={activeTab === "bots" ? openNewSession : openNewChannel}
                    >
                        {t(activeTab === "bots" ? "New Session" : "New Channel")}
                    </Btn>
                </div>
            </header>

            <div className={shell.botsBody}>
                <div className={shell.botsPane}>
                    {detail === null && activeTab === "bots" && (
                        <>
                            {botSessions.length === 0 ? (
                                <div className={shell.botsEmpty}>
                                    <p className={shell.botsEmptyTitle}>{t("No sessions yet")}</p>
                                    <p className={shell.botsEmptyDesc}>
                                        {t(
                                            "Create a bot session to run autonomous tasks or bind it to a messaging channel.",
                                        )}
                                    </p>
                                    <Btn
                                        variant="primary"
                                        icon={<PlusIcon size={13} />}
                                        onClick={openNewSession}
                                    >
                                        {t("New Session")}
                                    </Btn>
                                </div>
                            ) : (
                                <div className={shell.botsFlatList}>
                                    {botSessions.map((s) => {
                                        const proj = slice.projects[s.projectId];
                                        const thread = s.activeThreadId
                                            ? slice.threads[s.activeThreadId]
                                            : undefined;
                                        const drv = thread?.driverInstanceId
                                            ? slice.drivers[thread.driverInstanceId]
                                            : undefined;
                                        const approval =
                                            thread?.backing.kind === "owned"
                                                ? thread.backing.approvalProfile
                                                : undefined;
                                        const boundChan = bots.find(
                                            (b) => boundSessionIdOf(b, bindings) === s.id,
                                        );
                                        const wsLabel = proj?.isScratch
                                            ? "Scratch"
                                            : (proj?.name ?? "Scratch");
                                        const modelLabel = resolveFriendlyModelLabel(
                                            drv,
                                            thread?.model,
                                            thread?.driverKind,
                                        );
                                        return (
                                            <div
                                                key={s.id}
                                                role="button"
                                                tabIndex={0}
                                                className={shell.botsFlatRow}
                                                onClick={() => openEditSession(s.id)}
                                                onKeyDown={(e) => {
                                                    if (e.key === "Enter" || e.key === " ") {
                                                        e.preventDefault();
                                                        openEditSession(s.id);
                                                    }
                                                }}
                                            >
                                                <div className={shell.botsFlatMain}>
                                                    <span className={shell.botsFlatTitle}>
                                                        {s.title}
                                                    </span>
                                                    <span className={shell.botsFlatMeta}>
                                                        {[
                                                            wsLabel,
                                                            drv?.name,
                                                            modelLabel,
                                                            approval
                                                                ? formatApprovalProfileLabel(
                                                                      approval,
                                                                  )
                                                                : undefined,
                                                        ]
                                                            .filter(Boolean)
                                                            .join(" · ")}
                                                    </span>
                                                </div>
                                                <div
                                                    className={shell.botsFlatRight}
                                                    onClick={(e) => e.stopPropagation()}
                                                >
                                                    {boundChan && (
                                                        <Tag variant="blue">
                                                            {`${platformLabel(boundChan.platform)} · ${boundChan.name}`}
                                                        </Tag>
                                                    )}
                                                    <Btn
                                                        variant="ghost"
                                                        size="xs"
                                                        icon={<MessageSquareIcon size={12} />}
                                                        onClick={() => openChat(s.id)}
                                                    >
                                                        {t("Open Chat")}
                                                    </Btn>
                                                    <ChevronRightIcon
                                                        size={14}
                                                        className={shell.botsChevron}
                                                    />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </>
                    )}

                    {detail === null && activeTab === "channels" && (
                        <>
                            {bots.length === 0 ? (
                                <div className={shell.botsEmpty}>
                                    <p className={shell.botsEmptyTitle}>
                                        {t("No channels configured yet")}
                                    </p>
                                    <p className={shell.botsEmptyDesc}>
                                        {t(
                                            "Connect Telegram or an HTTP webhook to route external messages into a bot session.",
                                        )}
                                    </p>
                                    <Btn
                                        variant="primary"
                                        icon={<PlusIcon size={13} />}
                                        onClick={openNewChannel}
                                    >
                                        {t("New Channel")}
                                    </Btn>
                                </div>
                            ) : (
                                <div className={shell.botsFlatList}>
                                    {bots.map((bot) => {
                                        const sid = boundSessionIdOf(bot, bindings);
                                        const boundSess = sid ? slice.sessions[sid] : undefined;
                                        return (
                                            <div
                                                key={bot.id}
                                                role="button"
                                                tabIndex={0}
                                                className={shell.botsFlatRow}
                                                onClick={() => openEditChannel(bot)}
                                                onKeyDown={(e) => {
                                                    if (e.key === "Enter" || e.key === " ") {
                                                        e.preventDefault();
                                                        openEditChannel(bot);
                                                    }
                                                }}
                                            >
                                                <div className={shell.botsFlatMain}>
                                                    <div className={shell.botsFlatTitleRow}>
                                                        <Dot status={botDotStatus(bot)} />
                                                        <span className={shell.botsFlatTitle}>
                                                            {bot.name}
                                                        </span>
                                                        <Tag>{platformLabel(bot.platform)}</Tag>
                                                    </div>
                                                    <span className={shell.botsFlatMeta}>
                                                        {boundSess
                                                            ? `→ ${boundSess.title}`
                                                            : t("Not bound")}
                                                        {bot.lastError ? ` · ${bot.lastError}` : ""}
                                                    </span>
                                                </div>
                                                <div
                                                    className={shell.botsFlatRight}
                                                    onClick={(e) => e.stopPropagation()}
                                                >
                                                    <Switch
                                                        checked={bot.enabled}
                                                        ariaLabel={bot.name}
                                                        onChange={(v) =>
                                                            toggleChannelEnabled(bot, v)
                                                        }
                                                    />
                                                    <ChevronRightIcon
                                                        size={14}
                                                        className={shell.botsChevron}
                                                    />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </>
                    )}

                    {detail?.kind === "session" && (
                        <div className={shell.botsDetail}>
                            <div className={shell.botsDetailBar}>
                                <Btn
                                    variant="ghost"
                                    size="xs"
                                    icon={<ArrowLeftIcon size={13} />}
                                    onClick={() => setDetail(null)}
                                >
                                    {t("Back to list")}
                                </Btn>
                                <span className={shell.botsDetailTitle}>
                                    {editingSession ? editingSession.title : t("New Session")}
                                </span>
                                <div className={shell.botsFlatRight}>
                                    {editingSession && (
                                        <Btn
                                            variant="secondary"
                                            size="xs"
                                            icon={<MessageSquareIcon size={12} />}
                                            onClick={() => openChat(editingSession.id)}
                                        >
                                            {t("Open Chat")}
                                        </Btn>
                                    )}
                                </div>
                            </div>

                            <div className={shell.botsFormGrid}>
                                <Field
                                    label={t("Name")}
                                    hint={t("Display name shown in the Bots list and sidebar.")}
                                >
                                    <Input
                                        value={sessDraft.name}
                                        placeholder={t("Release Monitor Bot")}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, name: e.target.value }));
                                        }}
                                    />
                                </Field>
                                <Field
                                    label={t("Workspace")}
                                    hint={t(
                                        "Project directory for this session. Scratch uses an isolated temporary workspace.",
                                    )}
                                >
                                    <SelectMenu
                                        value={sessDraft.projectId}
                                        options={projectOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, projectId: v }));
                                        }}
                                    />
                                </Field>
                                <Field
                                    label={t("Driver")}
                                    hint={t("Agent provider used to execute turns.")}
                                >
                                    <SelectMenu
                                        value={sessDraft.driverId}
                                        options={driverOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({
                                                ...p,
                                                driverId: v,
                                                model: "",
                                            }));
                                        }}
                                    />
                                </Field>
                                <Field
                                    label={t("Default Model")}
                                    hint={t("Leave as default to inherit the provider's model.")}
                                >
                                    <SelectMenu
                                        value={sessDraft.model}
                                        options={modelOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, model: v }));
                                        }}
                                    />
                                </Field>
                                <Field
                                    label={t("Permission Profile")}
                                    hint={t(
                                        "Controls whether tool calls run automatically or pause for approval.",
                                    )}
                                >
                                    <SelectMenu
                                        value={sessDraft.approval}
                                        options={approvalOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, approval: v }));
                                        }}
                                    />
                                </Field>
                            </div>

                            <div className={shell.botsDetailSection}>
                                <Field
                                    label={t("Prompt (optional)")}
                                    hint={t(
                                        "Optional system prompt or persona injected on every turn of this bot session.",
                                    )}
                                >
                                    <Textarea
                                        className={shell.botsPromptEditor}
                                        value={sessDraft.prompt}
                                        placeholder={t(
                                            "You are an autonomous assistant monitoring repository health...",
                                        )}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, prompt: e.target.value }));
                                        }}
                                    />
                                </Field>
                                <span className={`${shell.botsFlatMeta} h-mono`}>
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: sessDraft.prompt.length,
                                        tokens: Math.ceil(sessDraft.prompt.length / 4),
                                    })}
                                </span>
                            </div>

                            {editingSession && (
                                <div className={shell.botsDetailSection}>
                                    <span className={shell.botsSectionLabel}>
                                        {t("Bound Channel")}
                                    </span>
                                    {(() => {
                                        const boundChan = bots.find(
                                            (b) =>
                                                boundSessionIdOf(b, bindings) === editingSession.id,
                                        );
                                        if (!boundChan) {
                                            return (
                                                <span className={shell.botsFlatMeta}>
                                                    {t("Not bound")}
                                                </span>
                                            );
                                        }
                                        return (
                                            <div className={shell.botsInlineRow}>
                                                <Dot status={botDotStatus(boundChan)} />
                                                <span>{boundChan.name}</span>
                                                <Tag>{platformLabel(boundChan.platform)}</Tag>
                                                <Btn
                                                    variant="ghost"
                                                    size="xs"
                                                    onClick={() => {
                                                        client.setBotsTab("channels");
                                                        openEditChannel(boundChan);
                                                    }}
                                                >
                                                    {t("Configure")}
                                                </Btn>
                                            </div>
                                        );
                                    })()}
                                </div>
                            )}

                            <div className={shell.botsDetailFooter}>
                                <div className={shell.botsInlineRow}>
                                    <Btn
                                        variant="primary"
                                        disabled={!sessDraft.name.trim()}
                                        onClick={saveSession}
                                    >
                                        {t(editingSession ? "Save" : "Create")}
                                    </Btn>
                                    {savedNotice && (
                                        <span className={shell.botsSaved}>{t("Saved")}</span>
                                    )}
                                </div>
                                {editingSession && (
                                    <ConfirmButton
                                        variant="danger"
                                        size="xs"
                                        icon={<TrashIcon size={12} />}
                                        label={t("Delete Session")}
                                        onConfirm={() => deleteSession(editingSession.id)}
                                    />
                                )}
                            </div>
                        </div>
                    )}

                    {detail?.kind === "channel" && (
                        <div className={shell.botsDetail}>
                            <div className={shell.botsDetailBar}>
                                <Btn
                                    variant="ghost"
                                    size="xs"
                                    icon={<ArrowLeftIcon size={13} />}
                                    onClick={() => setDetail(null)}
                                >
                                    {t("Back to list")}
                                </Btn>
                                <span className={shell.botsDetailTitle}>
                                    {editingChannel ? editingChannel.name : t("New Channel")}
                                </span>
                                <div className={shell.botsFlatRight}>
                                    <Switch
                                        checked={chanDraft.enabled}
                                        label={t("Enable channel")}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({ ...p, enabled: v }));
                                        }}
                                    />
                                </div>
                            </div>

                            <div className={shell.botsFormGrid}>
                                <Field
                                    label={t("Name")}
                                    hint={t("Display name for this messaging channel.")}
                                >
                                    <Input
                                        value={chanDraft.name}
                                        placeholder="Telegram Bot"
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({ ...p, name: e.target.value }));
                                        }}
                                    />
                                </Field>
                                <Field
                                    label={t("Platform")}
                                    hint={t(
                                        "Transport protocol used to send and receive messages.",
                                    )}
                                >
                                    <SelectMenu
                                        value={chanDraft.platform}
                                        disabled={Boolean(editingChannel)}
                                        options={[
                                            { value: "telegram", label: "Telegram" },
                                            { value: "webhook", label: "HTTP Webhook" },
                                        ]}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({ ...p, platform: v }));
                                        }}
                                    />
                                </Field>

                                {chanDraft.platform === "telegram" ? (
                                    <>
                                        <Field
                                            label="Bot Token"
                                            hint={t(
                                                "Token issued by @BotFather. Leave blank when editing to keep the current token.",
                                            )}
                                        >
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.token}
                                                placeholder={
                                                    editingChannel
                                                        ? t("Leave blank to keep current")
                                                        : "123456:ABC..."
                                                }
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        token: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field
                                            label="API Base URL"
                                            hint={t(
                                                "Optional custom Telegram Bot API endpoint. Leave blank for the official API.",
                                            )}
                                        >
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.apiBaseUrl}
                                                placeholder="https://api.telegram.org"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        apiBaseUrl: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                ) : (
                                    <>
                                        <Field
                                            label={t("Outbound Webhook URL")}
                                            hint={t(
                                                "Endpoint receiving outgoing bot replies via HTTP POST.",
                                            )}
                                        >
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.outboundUrl}
                                                placeholder="https://..."
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        outboundUrl: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field
                                            label={t("Shared Secret (env var or value)")}
                                            hint={t(
                                                "Used to sign and verify webhook requests. Supports $ENV_VAR or a literal value.",
                                            )}
                                        >
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.secret}
                                                placeholder={
                                                    editingChannel
                                                        ? t("Leave blank to keep current")
                                                        : ""
                                                }
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        secret: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                )}
                            </div>

                            {editingChannel && editingChannel.platform === "webhook" && (
                                <div className={shell.botsInlineRow}>
                                    <span className={shell.botsSectionLabel}>
                                        {t("Inbound Webhook URL")}
                                    </span>
                                    <code className={shell.botsMonoUrl} dir="ltr">
                                        {buildWebhookUrl(endpoint, editingChannel.id)}
                                    </code>
                                    <CopyButton
                                        text={buildWebhookUrl(endpoint, editingChannel.id)}
                                        label={t("Copy URL")}
                                    />
                                </div>
                            )}

                            <div className={shell.botsDetailSection}>
                                <span className={shell.botsSectionLabel}>{t("Bound Session")}</span>
                                <span className={shell.botsFlatMeta}>
                                    {t(
                                        "Incoming messages from this channel are routed to the selected bot session.",
                                    )}
                                </span>
                                <div className={shell.botsBindRow}>
                                    <div className={shell.botsBindSelect}>
                                        <SelectMenu
                                            value={chanDraft.sessionId}
                                            options={sessionOptions}
                                            onChange={(v) => {
                                                setSavedNotice(false);
                                                setChanDraft((p) => ({ ...p, sessionId: v }));
                                            }}
                                        />
                                    </div>
                                    {editingChannel && chanDraft.sessionId && (
                                        <>
                                            <Btn
                                                variant="ghost"
                                                size="xs"
                                                icon={<MessageSquareIcon size={12} />}
                                                onClick={() => openChat(chanDraft.sessionId)}
                                            >
                                                {t("Open Chat")}
                                            </Btn>
                                            <Btn
                                                variant="secondary"
                                                size="xs"
                                                onClick={() => unbindChannel(editingChannel.id)}
                                            >
                                                {t("Unbind")}
                                            </Btn>
                                        </>
                                    )}
                                </div>
                            </div>

                            {editingChannel && (
                                <div className={shell.botsDetailSection}>
                                    <div className={shell.botsInlineRow}>
                                        <Dot status={botDotStatus(editingChannel)} />
                                        <span className={shell.botsFlatMeta}>
                                            {`IN ${editingChannel.messagesIn ?? 0} · OUT ${editingChannel.messagesOut ?? 0}`}
                                        </span>
                                        <Btn
                                            variant="secondary"
                                            size="xs"
                                            disabled={testing}
                                            onClick={() => testChannel(editingChannel.id)}
                                        >
                                            {t(testing ? "Testing..." : "Test Connection")}
                                        </Btn>
                                    </div>
                                    {testResult && (
                                        <div
                                            className={
                                                testResult.ok
                                                    ? shell.botsTestOk
                                                    : shell.botsTestFail
                                            }
                                        >
                                            {testResult.detail}
                                        </div>
                                    )}
                                    {!testResult && editingChannel.lastError && (
                                        <div className={shell.botsTestFail}>
                                            {editingChannel.lastError}
                                        </div>
                                    )}
                                </div>
                            )}

                            <div className={shell.botsDetailFooter}>
                                <div className={shell.botsInlineRow}>
                                    <Btn
                                        variant="primary"
                                        disabled={!chanDraft.name.trim()}
                                        onClick={saveChannel}
                                    >
                                        {t(editingChannel ? "Save" : "Create")}
                                    </Btn>
                                    {savedNotice && (
                                        <span className={shell.botsSaved}>{t("Saved")}</span>
                                    )}
                                </div>
                                {editingChannel && (
                                    <ConfirmButton
                                        variant="danger"
                                        size="xs"
                                        icon={<TrashIcon size={12} />}
                                        label={t("Delete Channel")}
                                        onConfirm={() => deleteChannel(editingChannel.id)}
                                    />
                                )}
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
