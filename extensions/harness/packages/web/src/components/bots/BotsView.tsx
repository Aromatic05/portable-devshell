import type { BotRecord, SessionPersona } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { resolveFriendlyModelLabel } from "../../lib/format.js";
import shell from "../../styles/Shell.module.css";
import { ChevronRightIcon, PanelLeftIcon, PlusIcon, SettingsIcon } from "../ui/Icons.js";
import { Btn, Dot, IconBtn, Switch, Tag } from "../ui/Primitives.js";
import {
    botDotStatus,
    cfgStr,
    openSessionChat,
    platformLabel,
    toolProfileMeta,
} from "./botConfigUtils.js";
import { BotProfilesPanel } from "./BotOpsPanels.js";
import { useChannelState } from "./useChannelState.js";

export function BotsView({
    sidebarOpen,
    onToggleSidebar,
}: { readonly sidebarOpen?: boolean; readonly onToggleSidebar?: () => void } = {}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const slice = useHarnessSelector(
        (st) => ({
            activeTab: st.ui.botsTab,
            projects: st.server.projects,
            drivers: st.server.drivers,
            sessions: st.server.sessions,
            threads: st.server.threads,
            channelRevision: st.server.channelRevision,
        }),
        shallowEqual,
    );

    const { bots, bindings, profiles, allPairings, triggers, botById, reloadChannelState } =
        useChannelState({ channelRevision: slice.channelRevision });
    const [personas, setPersonas] = useState<Record<string, SessionPersona>>({});

    const aliveSessions = useMemo(
        () =>
            Object.values(slice.sessions)
                .filter((s) => s.lifecycle === "alive")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        [slice.sessions],
    );
    const sessionIdsKey = useMemo(
        () =>
            aliveSessions
                .map((s) => s.id)
                .sort()
                .join(","),
        [aliveSessions],
    );

    useEffect(() => {
        let alive = true;
        const sids = sessionIdsKey ? sessionIdsKey.split(",") : [];
        void Promise.all([
            reloadChannelState(),
            Promise.all(
                sids.slice(0, 100).map(async (sessionId) => {
                    const p = await client.channels.getPersona({ sessionId }).catch(() => null);
                    return p ? ([sessionId, p] as const) : undefined;
                }),
            ),
        ]).then(([, personaEntries]) => {
            if (!alive) return;
            const nextPersonas: Record<string, SessionPersona> = {};
            for (const entry of personaEntries) if (entry) nextPersonas[entry[0]] = entry[1];
            setPersonas(nextPersonas);
        });
        return () => {
            alive = false;
        };
    }, [client, sessionIdsKey, reloadChannelState]);

    const botSessions = useMemo(() => {
        const linked = new Set<string>();
        for (const b of bindings) linked.add(b.sessionId);
        for (const tr of triggers) linked.add(tr.sessionId);
        for (const bot of bots) {
            const sid = cfgStr(bot.config, "sessionId", "defaultSessionId");
            if (sid) linked.add(sid);
        }
        return aliveSessions.filter((s) =>
            Boolean(personas[s.id] || s.memoryScopeId?.startsWith("session:") || linked.has(s.id)),
        );
    }, [aliveSessions, personas, bindings, triggers, bots]);

    const openChat = (sessionId: string) => openSessionChat(client, slice.sessions[sessionId]);

    const onRowKeyDown = (action: () => void) => (e: React.KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            action();
        }
    };

    const toggleChannelEnabled = (bot: BotRecord, enabled: boolean) => {
        void run(async () => {
            await client.channels.updateBot({ botId: bot.id, enabled });
            await reloadChannelState();
        });
    };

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
                                ["profiles", "Persona Profiles", profiles.length],
                            ] as const
                        ).map(([tid, lbl, cnt]) => (
                            <button
                                key={tid}
                                type="button"
                                role="tab"
                                aria-selected={slice.activeTab === tid}
                                data-testid={`bots-tab-${tid === "bots" ? "sessions" : tid}`}
                                className={`${shell.botsTab}${slice.activeTab === tid ? ` ${shell.botsTabActive}` : ""}`}
                                onClick={() => client.setBotsTab(tid)}
                            >
                                <span>{t(lbl)}</span>
                                <span className={shell.botsTabCount}>{cnt}</span>
                            </button>
                        ))}
                    </div>
                </div>
                {slice.activeTab !== "profiles" && (
                    <Btn
                        variant="primary"
                        size="sm"
                        icon={<PlusIcon size={13} />}
                        onClick={() =>
                            client.setBotsIntent({
                                kind: slice.activeTab === "bots" ? "session" : "channel",
                                id: null,
                            })
                        }
                    >
                        {t(slice.activeTab === "bots" ? "New Session" : "New Channel")}
                    </Btn>
                )}
            </header>

            <div className={shell.botsScroll}>
                <div className={shell.botsInner}>
                    {slice.activeTab === "bots" && (
                        <>
                            <div className={shell.botsSectionIntro}>
                                <div>
                                    <h2 className={shell.botsSectionHeading}>
                                        {t("Bot Sessions")}
                                    </h2>
                                    <p className={shell.botsSectionSub}>
                                        {t(
                                            "Click any session to open its conversation, or use Settings to manage persona, memory, capabilities, and bound channels.",
                                        )}
                                    </p>
                                </div>
                            </div>
                            {botSessions.length === 0 ? (
                                <div className={shell.botsEmpty}>
                                    <p className={shell.botsEmptyTitle}>
                                        {t("No Bot Sessions yet")}
                                    </p>
                                    <p className={shell.botsEmptyDesc}>
                                        {t(
                                            "Create a bot session with its own dedicated memory, model, persona, and tool boundaries.",
                                        )}
                                    </p>
                                    <Btn
                                        variant="primary"
                                        icon={<PlusIcon size={13} />}
                                        onClick={() =>
                                            client.setBotsIntent({ kind: "session", id: null })
                                        }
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
                                        const sessBindings = bindings.filter(
                                            (b) => b.sessionId === s.id,
                                        );
                                        const tp = personas[s.id]?.policy?.toolProfile;
                                        const tpMeta = tp ? toolProfileMeta(tp) : null;
                                        const wsLabel = proj?.isScratch
                                            ? t("Session isolated")
                                            : (proj?.name ?? t("Session isolated"));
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
                                                onClick={() => openChat(s.id)}
                                                onKeyDown={onRowKeyDown(() => openChat(s.id))}
                                            >
                                                <div className={shell.botsFlatMain}>
                                                    <div className={shell.botsFlatTitleRow}>
                                                        <span className={shell.botsFlatTitle}>
                                                            {s.title}
                                                        </span>
                                                        {tpMeta && (
                                                            <Tag variant={tpMeta.variant}>
                                                                {t(tpMeta.label)}
                                                            </Tag>
                                                        )}
                                                    </div>
                                                    <span className={shell.botsFlatMeta}>
                                                        {[wsLabel, drv?.name, modelLabel]
                                                            .filter(Boolean)
                                                            .join(" · ")}
                                                    </span>
                                                </div>
                                                <div
                                                    className={shell.botsFlatRight}
                                                    onClick={(e) => e.stopPropagation()}
                                                >
                                                    {sessBindings.slice(0, 2).map((b) => {
                                                        const bot = botById.get(b.botId);
                                                        return (
                                                            <Tag key={b.id} variant="blue">
                                                                {`${bot ? platformLabel(bot.platform) : b.botId} · ${b.label || b.externalChatId}`}
                                                            </Tag>
                                                        );
                                                    })}
                                                    {sessBindings.length > 2 && (
                                                        <Tag>{`+${sessBindings.length - 2}`}</Tag>
                                                    )}
                                                    <Btn
                                                        variant="ghost"
                                                        size="xs"
                                                        icon={<SettingsIcon size={12} />}
                                                        onClick={() =>
                                                            client.setBotsIntent({
                                                                kind: "session",
                                                                id: s.id,
                                                                subTab: "overview",
                                                            })
                                                        }
                                                    >
                                                        {t("Settings")}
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

                    {slice.activeTab === "channels" && (
                        <>
                            <div className={shell.botsSectionIntro}>
                                <div>
                                    <h2 className={shell.botsSectionHeading}>{t("Channels")}</h2>
                                    <p className={shell.botsSectionSub}>
                                        {t(
                                            "Manage platform connections, group/friend routing, access control, rate limits, and token quotas.",
                                        )}
                                    </p>
                                </div>
                            </div>
                            {bots.length === 0 ? (
                                <div className={shell.botsEmpty}>
                                    <p className={shell.botsEmptyTitle}>
                                        {t("No channels configured yet")}
                                    </p>
                                    <p className={shell.botsEmptyDesc}>
                                        {t(
                                            "Connect Telegram, Matrix (with E2EE), OneBot v11 (QQ), or an HTTP webhook to route messages to your sessions.",
                                        )}
                                    </p>
                                    <Btn
                                        variant="primary"
                                        icon={<PlusIcon size={13} />}
                                        onClick={() =>
                                            client.setBotsIntent({ kind: "channel", id: null })
                                        }
                                    >
                                        {t("New Channel")}
                                    </Btn>
                                </div>
                            ) : (
                                <div className={shell.botsFlatList}>
                                    {bots.map((bot) => {
                                        const bList = bindings.filter((b) => b.botId === bot.id);
                                        const pendingCount = allPairings.filter(
                                            (p) => p.botId === bot.id,
                                        ).length;
                                        const targetNames = Array.from(
                                            new Set(
                                                bList
                                                    .map((b) => slice.sessions[b.sessionId]?.title)
                                                    .filter((x): x is string => Boolean(x)),
                                            ),
                                        );
                                        const routeSummary =
                                            bList.length > 0
                                                ? `${t("{n} bindings", { n: bList.length })} → ${targetNames.slice(0, 2).join(", ")}${targetNames.length > 2 ? ` +${targetNames.length - 2}` : ""}`
                                                : t("Not connected to any chat yet");
                                        const openChannel = () =>
                                            client.setBotsIntent({
                                                kind: "channel",
                                                id: bot.id,
                                                subTab: "chats",
                                            });
                                        return (
                                            <div
                                                key={bot.id}
                                                role="button"
                                                tabIndex={0}
                                                className={shell.botsFlatRow}
                                                onClick={openChannel}
                                                onKeyDown={onRowKeyDown(openChannel)}
                                            >
                                                <div className={shell.botsFlatMain}>
                                                    <div className={shell.botsFlatTitleRow}>
                                                        <Dot status={botDotStatus(bot)} />
                                                        <span className={shell.botsFlatTitle}>
                                                            {bot.name}
                                                        </span>
                                                        <Tag>{platformLabel(bot.platform)}</Tag>
                                                        {pendingCount > 0 && (
                                                            <Tag variant="amber">
                                                                {t("{n} pending", {
                                                                    n: pendingCount,
                                                                })}
                                                            </Tag>
                                                        )}
                                                    </div>
                                                    <span className={shell.botsFlatMeta}>
                                                        {routeSummary}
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
                                                    <Btn
                                                        variant="ghost"
                                                        size="xs"
                                                        icon={<SettingsIcon size={12} />}
                                                        onClick={openChannel}
                                                    >
                                                        {t("Settings")}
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

                    {slice.activeTab === "profiles" && (
                        <BotProfilesPanel
                            profiles={profiles}
                            onReload={async () => {
                                await reloadChannelState();
                            }}
                        />
                    )}
                </div>
            </div>
        </div>
    );
}
