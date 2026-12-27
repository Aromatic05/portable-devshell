import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/bots.css";
import * as Ic from "../ui/Icons.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    Btn,
    buildDriverMenuOptions,
    FieldGrid,
    fld,
    IconBtn,
    menuFld,
    parseCommaList,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
} from "../ui/Primitives.js";
import { BotSessionCard } from "./BotSessionCard.js";
import {
    BOT_APPROVAL_OPTS,
    BOT_EXEC_OPTS,
    DEFAULT_SUBS,
    fmtTestRes,
    isWh,
    makeBotDraft,
    type BotDraft,
    type BotsViewProps,
} from "./BotTypes.js";
import { ChannelCard, ChannelEditorForm } from "./ChannelCards.js";

export type { BotsViewProps, CreateBotSessionInput } from "./BotTypes.js";

function groupByThread<T extends { threadId: string }>(items: readonly T[]) {
    const m = new Map<string, T[]>();
    for (const it of items)
        (m.get(it.threadId) ?? m.set(it.threadId, []).get(it.threadId)!).push(it);
    return m;
}

export function BotsView(props: BotsViewProps) {
    const { t } = useI18n();
    const {
        client,
        bots,
        botAdapters,
        projects,
        drivers,
        botThreads,
        initialTab = "sessions",
    } = props;
    const upsertBot =
        props.onUpsertBot ??
        (client &&
            ((b: Parameters<typeof client.upsertBot>[0]) =>
                client.upsertBot(b).then(() => undefined)));
    const deleteBot =
        props.onDeleteBot ??
        (client && ((id: string) => client.deleteBot(id).then(() => undefined)));
    const setBotEnabled =
        props.onSetBotEnabled ??
        (client &&
            ((id: string, en: boolean) => client.setBotEnabled(id, en).then(() => undefined)));
    const testBot = props.onTestBot ?? client?.testBot;
    const [activeTab, setActiveTab] = useState<"sessions" | "channels">(initialTab);
    const [expId, setExpId] = useState<string | undefined>(props.initialSelectedSessionId);
    useEffect(() => setActiveTab(initialTab), [initialTab]);
    useEffect(() => {
        if (!props.initialSelectedSessionId) return;
        setExpId(props.initialSelectedSessionId);
        setActiveTab("sessions");
    }, [props.initialSelectedSessionId]);

    const [creatorOpen, setCreatorOpen] = useState(false);
    const [sDraft, patchS, resetS] = useDraftState({
        name: "",
        description: "",
        systemPrompt: "",
        projectId: projects[0]?.id ?? "",
        driverInstanceId: drivers.find((d) => d.config.enabled)?.config.id ?? "",
        model: "",
        approvalProfile: "workspace-auto" as "" | C.ApprovalProfile,
        executionMode: "local-hybrid" as "" | C.ExecutionMode,
    });
    const sessAct = useAsyncAction();

    const [editorOpen, setEditorOpen] = useState(false);
    const [bDraft, patchB, resetB] = useDraftState<BotDraft>(() =>
        makeBotDraft("webhook", botAdapters),
    );
    const botAct = useAsyncAction();
    const [testId, setTestId] = useState<string | undefined>();
    const [testRes, setTestRes] = useState<Record<string, { ok: boolean; message: string }>>({});

    const channelById = useMemo(() => new Map(bots.map((b) => [b.config.id, b])), [bots]);
    const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
    const sessions = useMemo(() => {
        const m = new Map(botThreads.map((th) => [th.id, th]));
        if (expId && !m.has(expId)) {
            const hit = props.allThreads?.find((th) => th.id === expId);
            if (hit) m.set(hit.id, hit);
        }
        return [...m.values()];
    }, [botThreads, props.allThreads, expId]);
    const bindsByT = useMemo(
        () => groupByThread(props.channelBindings ?? []),
        [props.channelBindings],
    );
    const trigsByT = useMemo(() => groupByThread(props.triggers ?? []), [props.triggers]);

    const projOpts = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: t("No default project") },
            ...projects.map((p) => ({
                value: p.id,
                label: p.name,
                description: p.target.instance,
            })),
        ],
        [projects, t],
    );
    const sProjOpts = useMemo<PopoverMenuOption[]>(
        () => projects.map((p) => ({ value: p.id, label: p.name })),
        [projects],
    );
    const drvOpts = useMemo(
        () => buildDriverMenuOptions(drivers, "Workspace default"),
        [drivers, t],
    );
    const chOpts = useMemo<PopoverMenuOption[]>(
        () =>
            bots.map((b) => ({
                value: b.config.id,
                label: b.config.name,
                description: b.config.kind,
            })),
        [bots],
    );
    const adOpts = useMemo<PopoverMenuOption[]>(() => {
        const l = botAdapters.map((a) => ({
            value: a.kind,
            label: a.label,
            description: a.implemented ? t("Ready") : t("Coming soon"),
        }));
        return l.some((o) => o.value === "webhook")
            ? l
            : [{ value: "webhook", label: "Webhook" }, ...l];
    }, [botAdapters, t]);

    const runningCount = bots.filter((b) => b.status === "running").length;
    const kindLabel = (k: C.ChannelKind) =>
        botAdapters.find((a) => a.kind === k)?.label ?? k[0]!.toUpperCase() + k.slice(1);
    const openEditor = (k: C.ChannelKind, cfg?: C.BotConfigRecord) => {
        resetB(makeBotDraft(k, botAdapters, cfg));
        botAct.clear();
        setEditorOpen(true);
    };

    const createSession = (e: FormEvent) => {
        e.preventDefault();
        if (!props.onCreateBotSession) return;
        const pid = sDraft.projectId || projects[0]?.id || "";
        if (!sDraft.name.trim() || !pid)
            return sessAct.setError(t("Session name and project are required."));
        void sessAct.run(async () => {
            const id = await props.onCreateBotSession!({
                projectId: pid,
                name: sDraft.name.trim(),
                description: sDraft.description.trim() || undefined,
                systemPrompt: sDraft.systemPrompt.trim() || undefined,
                driverInstanceId: sDraft.driverInstanceId || undefined,
                model: sDraft.model.trim() || undefined,
                approvalProfile: sDraft.approvalProfile || undefined,
                executionMode: sDraft.executionMode || undefined,
            });
            resetS();
            setCreatorOpen(false);
            if (id) setExpId(id);
        });
    };

    const saveBot = (e: FormEvent) => {
        e.preventDefault();
        if (!bDraft.name.trim()) return botAct.setError(t("Channel name is required."));
        void botAct.run(async () => {
            const cleanCfg = Object.fromEntries(
                Object.entries(bDraft.config)
                    .map(([k, v]) => [k, v.trim()])
                    .filter(([, v]) => v),
            );
            const allowed = parseCommaList(bDraft.allowedChatIdsText);
            await upsertBot?.({
                ...(bDraft.id ? { id: bDraft.id } : {}),
                name: bDraft.name.trim(),
                kind: bDraft.kind,
                enabled: bDraft.enabled,
                defaultProjectId: bDraft.defaultProjectId || undefined,
                defaultDriverInstanceId: bDraft.defaultDriverInstanceId || undefined,
                defaultApprovalProfile: bDraft.defaultApprovalProfile || undefined,
                defaultExecutionMode: bDraft.defaultExecutionMode || undefined,
                outboundUrl: isWh(bDraft.kind) ? bDraft.outboundUrl.trim() || undefined : undefined,
                secretRef: isWh(bDraft.kind) ? bDraft.secretRef.trim() || undefined : undefined,
                allowedChatIds: allowed.length ? allowed : undefined,
                eventSubscriptions: bDraft.eventSubscriptions.length
                    ? bDraft.eventSubscriptions
                    : DEFAULT_SUBS,
                config: Object.keys(cleanCfg).length ? cleanCfg : undefined,
            });
            setEditorOpen(false);
        });
    };

    const runTestBot = (id: string) => {
        if (!testBot) return;
        setTestId(id);
        void testBot(id)
            .then((r) => setTestRes((x) => ({ ...x, [id]: fmtTestRes(r) })))
            .catch((e: unknown) =>
                setTestRes((x) => ({
                    ...x,
                    [id]: { ok: false, message: e instanceof Error ? e.message : String(e) },
                })),
            )
            .finally(() => setTestId(undefined));
    };

    const creatorRows = [
        [
            fld<typeof sDraft>("name", t("Bot Name"), "new-bot-name", t("Release Monitor Bot"), {
                required: true,
            }),
            menuFld<typeof sDraft>("projectId", t("Project"), "new-bot-proj", sProjOpts),
            fld<typeof sDraft>(
                "description",
                t("Description"),
                "new-bot-desc",
                t("Watches CI runs and alerts team"),
            ),
            menuFld<typeof sDraft>("driverInstanceId", t("Driver"), "new-bot-driver", drvOpts),
            menuFld<typeof sDraft>(
                "approvalProfile",
                t("Permission Profile"),
                "new-bot-approval",
                translateOpts(BOT_APPROVAL_OPTS, t),
            ),
            menuFld<typeof sDraft>(
                "executionMode",
                t("Execution Mode"),
                "new-bot-exec",
                translateOpts(BOT_EXEC_OPTS, t),
            ),
        ],
        fld<typeof sDraft>(
            "systemPrompt",
            t("System Prompt / Persona Instructions"),
            "new-bot-prompt",
            t("You are an autonomous assistant monitoring repository health..."),
            { type: "textarea" },
        ),
    ];
    const cardCtx = { bots, channelById, channelOpts: chOpts, kindLabel, p: props };

    return (
        <div className="bots-view" data-testid="bots-view">
            <header className="bots-header">
                <div className="bots-header-left">
                    {props.onOpenMobileSidebar && (
                        <IconBtn
                            label={t("Open navigation sidebar")}
                            className="mobile-only"
                            onClick={props.onOpenMobileSidebar}
                        >
                            <Ic.MenuIcon size={16} />
                        </IconBtn>
                    )}
                    <div className="bots-header-title-wrap">
                        <div className="bots-header-title-row">
                            <Ic.BotIcon size={17} />
                            <h1 className="bots-header-title">{t("Bots & Channels")}</h1>
                            <Tag variant={runningCount > 0 ? "emerald" : "neutral"}>
                                {t("{count} running", { count: runningCount })}
                            </Tag>
                        </div>
                        <p className="bots-header-sub">
                            {t(
                                "Manage autonomous Bot Sessions, mounted messaging channels, and event triggers.",
                            )}
                        </p>
                    </div>
                </div>
                <div className="bots-header-actions">
                    <div className="bots-tabs" role="tablist" aria-label={t("Bots sections")}>
                        {(
                            [
                                ["sessions", "Bot Sessions", sessions.length],
                                ["channels", "Channels", bots.length],
                            ] as const
                        ).map(([tid, label, count]) => (
                            <button
                                key={tid}
                                type="button"
                                role="tab"
                                aria-selected={activeTab === tid}
                                data-testid={`bots-tab-${tid}`}
                                className={`bots-tab${activeTab === tid ? " bots-tab--active" : ""}`}
                                onClick={() => setActiveTab(tid)}
                            >
                                <span>{t(label)}</span>
                                <span className="bots-tab-count">{count}</span>
                            </button>
                        ))}
                    </div>
                    {activeTab === "sessions" ? (
                        <Btn
                            variant="primary"
                            size="sm"
                            testId="new-bot-session-btn"
                            icon={<Ic.PlusIcon size={13} />}
                            onClick={() => {
                                patchS({ projectId: sDraft.projectId || projects[0]?.id || "" });
                                sessAct.clear();
                                setCreatorOpen((p) => !p);
                            }}
                        >
                            {t("New Bot Session")}
                        </Btn>
                    ) : (
                        <Btn
                            variant="primary"
                            size="sm"
                            testId="add-channel-btn"
                            icon={<Ic.PlusIcon size={13} />}
                            onClick={() => openEditor("webhook")}
                        >
                            {t("Add Channel")}
                        </Btn>
                    )}
                    {props.onBackToThreads && (
                        <Btn variant="ghost" size="sm" onClick={props.onBackToThreads}>
                            {t("Back to Chat")}
                        </Btn>
                    )}
                </div>
            </header>
            <div className="bots-body">
                {activeTab === "sessions" ? (
                    <div className="bots-sessions-pane">
                        {!bots.length && (
                            <div className="bots-banner" data-testid="bots-no-channels-cta">
                                <div className="bots-banner-copy">
                                    <Ic.LinkIcon size={14} />
                                    <span>
                                        {t(
                                            "No messaging channels configured yet. Connect Telegram, Webhook, or Discord to mount onto your Bot Sessions.",
                                        )}
                                    </span>
                                </div>
                                <Btn onClick={() => setActiveTab("channels")}>
                                    {t("Configure Channels")}
                                </Btn>
                            </div>
                        )}
                        {creatorOpen && (
                            <form
                                className="bots-card bots-creator-form"
                                data-testid="bot-session-creator"
                                onSubmit={createSession}
                            >
                                <div className="bots-card-head">
                                    <h3 className="bots-section-title">{t("New Bot Session")}</h3>
                                    <IconBtn
                                        label={t("Close")}
                                        onClick={() => setCreatorOpen(false)}
                                    >
                                        <Ic.XIcon size={14} />
                                    </IconBtn>
                                </div>
                                {sessAct.error && (
                                    <div className="form-error" role="alert">
                                        {sessAct.error}
                                    </div>
                                )}
                                <FieldGrid
                                    draft={{
                                        ...sDraft,
                                        projectId: sDraft.projectId || projects[0]?.id || "",
                                    }}
                                    patch={patchS}
                                    rowClass="bots-form-grid"
                                    rows={creatorRows}
                                />
                                <div className="bots-form-actions">
                                    <Btn
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => setCreatorOpen(false)}
                                    >
                                        {t("Cancel")}
                                    </Btn>
                                    <Btn
                                        variant="primary"
                                        size="sm"
                                        type="submit"
                                        disabled={sessAct.busy}
                                    >
                                        {sessAct.busy ? t("Creating...") : t("Create Bot Session")}
                                    </Btn>
                                </div>
                            </form>
                        )}
                        {!sessions.length ? (
                            <div className="bots-empty" data-testid="bot-sessions-empty-state">
                                <Ic.BotIcon size={22} />
                                <h3>{t("No Bot Sessions yet")}</h3>
                                <p>
                                    {t(
                                        "Create a persistent Bot Session or promote any thread from its Details card.",
                                    )}
                                </p>
                            </div>
                        ) : (
                            <div className="bots-session-list">
                                {sessions.map((th) => (
                                    <BotSessionCard
                                        key={th.id}
                                        thread={th}
                                        expanded={expId === th.id}
                                        project={projectById.get(th.projectId)}
                                        bindings={bindsByT.get(th.id) ?? []}
                                        triggers={trigsByT.get(th.id) ?? []}
                                        onToggleExpand={() =>
                                            setExpId(expId === th.id ? undefined : th.id)
                                        }
                                        ctx={cardCtx}
                                    />
                                ))}
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="bots-channels-pane">
                        {editorOpen && (
                            <ChannelEditorForm
                                draft={bDraft}
                                patch={patchB}
                                reset={resetB}
                                botAdapters={botAdapters}
                                adapterOpts={adOpts}
                                projectOpts={projOpts}
                                driverOpts={drvOpts}
                                saving={botAct.busy}
                                err={botAct.error}
                                onClose={() => setEditorOpen(false)}
                                onSubmit={saveBot}
                            />
                        )}
                        <section className="bots-section">
                            <h2 className="bots-section-title">
                                {t("Configured Channels ({count})", { count: bots.length })}
                            </h2>
                            {!bots.length ? (
                                <div className="bots-empty" data-testid="bots-empty-state">
                                    <Ic.GlobeIcon size={20} />
                                    <p>{t("No messaging channels configured yet.")}</p>
                                </div>
                            ) : (
                                <div className="bots-cards-grid">
                                    {bots.map((entry) => (
                                        <ChannelCard
                                            key={entry.config.id}
                                            entry={entry}
                                            project={
                                                entry.config.defaultProjectId
                                                    ? projectById.get(entry.config.defaultProjectId)
                                                    : undefined
                                            }
                                            kindLabel={kindLabel}
                                            testing={testId === entry.config.id}
                                            testResult={testRes[entry.config.id]}
                                            onToggleEnabled={(en) =>
                                                void setBotEnabled?.(entry.config.id, en)
                                            }
                                            onTest={() => runTestBot(entry.config.id)}
                                            onEdit={() =>
                                                openEditor(entry.config.kind, entry.config)
                                            }
                                            onDelete={() =>
                                                deleteBot?.(entry.config.id) ?? Promise.resolve()
                                            }
                                        />
                                    ))}
                                </div>
                            )}
                        </section>
                        <section className="bots-section">
                            <h2 className="bots-section-title">
                                {t("Available Channel Adapters")}
                            </h2>
                            <div className="bots-adapters-grid">
                                {botAdapters.map((a) => (
                                    <div
                                        key={a.kind}
                                        className="bots-card bots-adapter-card"
                                        data-testid={`bot-adapter-${a.kind}`}
                                    >
                                        <div className="bots-card-head">
                                            <span className="bots-card-name">{a.label}</span>
                                            <Tag variant={a.implemented ? "emerald" : "neutral"}>
                                                {a.implemented ? t("Ready") : t("Planned")}
                                            </Tag>
                                        </div>
                                        <p className="bots-adapter-desc">{a.description}</p>
                                        <div className="bots-adapter-caps">
                                            {a.supportsInbound && <Tag>{t("Inbound")}</Tag>}
                                            {a.supportsOutbound && <Tag>{t("Outbound")}</Tag>}
                                            {a.supportsApprovals && <Tag>{t("Approvals")}</Tag>}
                                        </div>
                                        <Btn
                                            disabled={!a.implemented}
                                            icon={<Ic.PlusIcon size={11} />}
                                            onClick={() => openEditor(a.kind)}
                                        >
                                            {t("Configure")}
                                        </Btn>
                                    </div>
                                ))}
                            </div>
                        </section>
                    </div>
                )}
            </div>
        </div>
    );
}
