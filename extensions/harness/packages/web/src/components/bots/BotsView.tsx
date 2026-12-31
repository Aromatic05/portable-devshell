import type {
    ApprovalProfile,
    BotDeliveryRecord,
    BotEventSubscription,
    BotPlatform,
    BotRecord,
    BotRuntimeStatus,
    BotTestResult,
    ChannelBinding,
    ChannelReplyMode,
    ExecutionMode,
    InteractMode,
    JsonObject,
    SessionPersona,
    TriggerKind,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import {
    formatApprovalProfileLabel,
    formatExecutionModeLabel,
    formatTimestamp,
} from "../../lib/format.js";
import shell from "../../styles/Shell.module.css";
import {
    ArrowLeftIcon,
    BotIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ClockIcon,
    FolderIcon,
    GlobeIcon,
    LinkIcon,
    MessageSquareIcon,
    PanelLeftIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    RefreshIcon,
    ShieldIcon,
    TrashIcon,
    XIcon,
    ZapIcon,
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
    type BadgeVariant,
    type SelectMenuOption,
} from "../ui/Primitives.js";

type TriggerPreset = "cron" | "timer" | "callback" | "watcher";
type TimerUnit = "s" | "m" | "h";

const CHANNEL_ADAPTERS: readonly (readonly [
    string,
    BotPlatform | undefined,
    string,
    string,
    boolean,
    boolean,
])[] = [
    [
        "webhook",
        "webhook",
        "HTTP Webhook",
        "HTTP inbound & outbound webhook adapter with shared secret verification",
        true,
        true,
    ],
    [
        "telegram",
        "telegram",
        "Telegram Bot",
        "Telegram Bot API long-polling adapter with inline approval buttons",
        true,
        true,
    ],
    [
        "discord",
        undefined,
        "Discord Bot",
        "Discord Gateway / interactions adapter slot",
        false,
        true,
    ],
    [
        "feishu",
        undefined,
        "Feishu / Lark Bot",
        "Feishu event callback / card approval adapter slot",
        false,
        true,
    ],
    ["qq", undefined, "QQ / OneBot v11", "OneBot v11 WebSocket / HTTP adapter slot", false, false],
];

const EVENT_SUBS: readonly (readonly [BotEventSubscription, string, string])[] = [
    ["turn.completed", "Turn completed", "Send final summary when an agent turn finishes"],
    ["approval.requested", "Approval requested", "Notify when a tool call waits for user approval"],
    ["turn.failed", "Turn failed", "Alert when a turn aborts or fails with an error"],
];
const DEFAULT_SUBS: readonly BotEventSubscription[] = EVENT_SUBS.map(([k]) => k);

const STATUS_BADGE: Record<BotRuntimeStatus, readonly [BadgeVariant, string]> = {
    running: ["emerald", "Running"],
    error: ["rose", "Error"],
    unconfigured: ["amber", "Unconfigured"],
    stopped: ["neutral", "Stopped"],
};

const TRIGGER_PRESETS: readonly (readonly [TriggerPreset, string])[] = [
    ["cron", "Cron Schedule"],
    ["timer", "One-shot Timer"],
    ["callback", "HTTP Callback"],
    ["watcher", "Task / Agent"],
];

const APPROVAL_CHOICES: readonly (readonly [ApprovalProfile, string])[] = [
    ["plan", "Plan"],
    ["ask", "Supervised"],
    ["workspace-auto", "Workspace Auto"],
    ["auto", "Full Access"],
];

const EXEC_CHOICES: readonly (readonly [ExecutionMode, string])[] = [
    ["local-hybrid", "Hybrid"],
    ["devshell-strict", "Full DevShell"],
    ["local-only", "No DevShell"],
];

const REPLY_CHOICES: readonly (readonly [ChannelReplyMode, string])[] = [
    ["fallback", "Fallback (auto reply if no channel tool call)"],
    ["auto", "Always auto-reply"],
    ["explicit_only", "Explicit tool calls only"],
];

const originPrefix = () =>
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" || window.location.protocol === "https:")
        ? window.location.origin
        : "";
const buildWebhookUrl = (id?: string) =>
    `${originPrefix()}/api/webhooks/${id?.trim() ? encodeURIComponent(id.trim()) : "<bot-id>"}`;
const buildWebhookCurl = (u: string) =>
    `curl -X POST "${u}" -H "Content-Type: application/json" -H "X-Harness-Secret: <secret>" -d '{"chatId":"ops","text":"Check git status"}'`;
const buildCallbackUrl = (tok: string) =>
    `${originPrefix()}/api/callbacks/${encodeURIComponent(tok.trim())}`;
const buildCallbackCurl = (u: string, sec: boolean) =>
    `curl -X POST "${u}" -H "Content-Type: application/json"${sec ? ' -H "X-Harness-Secret: <secret>"' : ""} -d '{"event":"ping"}'`;

function cfgStr(cfg: JsonObject | undefined, ...keys: string[]): string {
    for (const k of keys) {
        const v = cfg?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
}

function cfgStrList(cfg: JsonObject | undefined, key: string): string[] {
    const raw = cfg?.[key];
    if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
    return typeof raw === "string"
        ? raw
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
        : [];
}

function formatTriggerSummary(tr: TriggerRecord): string {
    if (tr.kind === "cron" && tr.cronExpression) return tr.cronExpression;
    if (tr.kind === "interval" && tr.intervalMs) {
        const s = Math.round(tr.intervalMs / 1000);
        return s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`;
    }
    if (tr.kind === "callback" && tr.callbackToken) return tr.callbackToken;
    return tr.taskId ? `task:${tr.taskId}` : (tr.eventType ?? "");
}

function TextFld({
    label,
    value,
    onChange,
    placeholder,
    dir,
}: {
    readonly label: string;
    readonly value: string;
    readonly onChange: (v: string) => void;
    readonly placeholder?: string;
    readonly dir?: "ltr" | "auto";
}) {
    return (
        <Field label={label}>
            <Input
                dir={dir}
                placeholder={placeholder}
                value={value}
                onChange={(e) => onChange(e.target.value)}
            />
        </Field>
    );
}

function MenuFld<T extends string>({
    label,
    value,
    options,
    onChange,
    disabled,
}: {
    readonly label: string;
    readonly value: T;
    readonly options: readonly SelectMenuOption<T>[];
    readonly onChange: (v: T) => void;
    readonly disabled?: boolean;
}) {
    return (
        <Field label={label}>
            <SelectMenu
                value={value}
                ariaLabel={label}
                options={options}
                disabled={disabled}
                onChange={onChange}
            />
        </Field>
    );
}

function BotWebhookBox({
    botId,
    compact = false,
}: {
    readonly botId?: string;
    readonly compact?: boolean;
}) {
    const { t } = useI18n();
    const url = buildWebhookUrl(botId);
    const curl = buildWebhookCurl(url);
    return (
        <div
            className={`${shell.botsEndpointBox}${compact ? ` ${shell.botsEndpointBoxCompact}` : ""}`}
            data-testid={botId ? `webhook-endpoint-${botId}` : "webhook-endpoint-preview"}
        >
            <div className={shell.botsEndpointHead}>
                <div className={shell.botsRow}>
                    <span className={shell.botsEndpointLabel}>{t("Inbound Webhook URL")}</span>
                    {!botId && <Tag>{t("Preview")}</Tag>}
                </div>
                <div className={shell.botsRow}>
                    <CopyButton
                        text={url}
                        label={t("Copy URL")}
                        copiedLabel={t("Copied!")}
                        variant="secondary"
                        iconSize={11}
                    />
                    <CopyButton
                        text={curl}
                        label={t("Copy curl")}
                        copiedLabel={t("Copied!")}
                        variant="ghost"
                        iconSize={11}
                    />
                </div>
            </div>
            <code className={shell.botsEndpointUrl} dir="ltr" data-testid="webhook-inbound-url">
                {url}
            </code>
            <details className={shell.botsCurlDetails}>
                <summary className={shell.botsCurlSummary}>{t("curl snippet")}</summary>
                <pre className={shell.botsCurlCode}>{curl}</pre>
            </details>
        </div>
    );
}

function BotDeliveriesBox({
    botId,
    deliveries,
}: {
    readonly botId: string;
    readonly deliveries: readonly BotDeliveryRecord[];
}) {
    const { t } = useI18n();
    if (!deliveries.length) return null;
    return (
        <details className={shell.botsDeliveries} data-testid={`bot-deliveries-${botId}`}>
            <summary className={shell.botsDeliveriesSummary}>
                {t("Recent Deliveries ({count})", { count: deliveries.length })}
            </summary>
            <div className={shell.botsDeliveryList}>
                {deliveries.map((d, i) => (
                    <div
                        key={`${d.timestamp}-${d.direction}-${i}`}
                        className={shell.botsDeliveryRow}
                    >
                        <span
                            className={`${shell.botsDeliveryDot} ${d.ok ? shell.botsDeliveryDotOk : shell.botsDeliveryDotFail}`}
                        />
                        <span
                            className={`${shell.botsDeliveryDir} ${d.direction === "in" ? shell.botsDeliveryDirIn : shell.botsDeliveryDirOut}`}
                        >
                            {d.direction === "in" ? "IN" : "OUT"}
                        </span>
                        {d.statusCode !== undefined && (
                            <span
                                className={
                                    d.ok ? shell.botsDeliveryCode : shell.botsDeliveryCodeFail
                                }
                            >
                                {d.statusCode}
                            </span>
                        )}
                        <span className={shell.botsDeliverySummary} title={d.summary}>
                            {d.summary}
                        </span>
                        <span className={shell.botsDeliveryTime}>
                            {formatTimestamp(d.timestamp)}
                        </span>
                    </div>
                ))}
            </div>
        </details>
    );
}

interface BotsUiState {
    readonly bots: readonly BotRecord[];
    readonly bindings: readonly ChannelBinding[];
    readonly triggers: readonly TriggerRecord[];
    readonly personas: Readonly<Record<string, SessionPersona>>;
    readonly testResults: Readonly<Record<string, BotTestResult>>;
    readonly testingBotId?: string;
    readonly firingTriggerId?: string;
    readonly expandedSessionId?: string;
    readonly personaName: string;
    readonly personaDesc: string;
    readonly personaPrompt: string;
    readonly personaEnabled: boolean;
    readonly personaSavedSid?: string;
    readonly showNewBotSession: boolean;
    readonly newName: string;
    readonly newDesc: string;
    readonly newProjectId: string;
    readonly newDriverId: string;
    readonly newApproval: ApprovalProfile;
    readonly newExecMode: ExecutionMode;
    readonly newPrompt: string;
    readonly mountSessionId?: string;
    readonly mountBotId: string;
    readonly mountChatId: string;
    readonly mountLabel: string;
    readonly mountReplyMode: ChannelReplyMode;
    readonly mountInbound: boolean;
    readonly mountOutbound: boolean;
    readonly trigSessionId?: string;
    readonly trigPreset: TriggerPreset;
    readonly trigName: string;
    readonly trigCron: string;
    readonly trigAfterAmount: string;
    readonly trigAfterUnit: TimerUnit;
    readonly trigCallbackId: string;
    readonly trigCallbackSecret: string;
    readonly trigTaskId: string;
    readonly trigDelivery: InteractMode;
    readonly trigIsolated: boolean;
    readonly trigOnce: boolean;
    readonly trigPrompt: string;
    readonly showChannelForm: boolean;
    readonly editBotId?: string;
    readonly chName: string;
    readonly chPlatform: BotPlatform;
    readonly chEnabled: boolean;
    readonly chDefaultProjectId: string;
    readonly chDefaultDriverId: string;
    readonly chDefaultApproval: "" | ApprovalProfile;
    readonly chDefaultExecMode: "" | ExecutionMode;
    readonly chOutboundUrl: string;
    readonly chSecretRef: string;
    readonly chBotTokenRef: string;
    readonly chApiBaseUrl: string;
    readonly chAllowedChats: string;
    readonly chEventSubs: readonly BotEventSubscription[];
}

const INITIAL_BOTS_UI: BotsUiState = {
    bots: [],
    bindings: [],
    triggers: [],
    personas: {},
    testResults: {},
    personaName: "",
    personaDesc: "",
    personaPrompt: "",
    personaEnabled: true,
    showNewBotSession: false,
    newName: "",
    newDesc: "",
    newProjectId: "",
    newDriverId: "",
    newApproval: "workspace-auto",
    newExecMode: "local-hybrid",
    newPrompt: "",
    mountBotId: "",
    mountChatId: "",
    mountLabel: "",
    mountReplyMode: "fallback",
    mountInbound: true,
    mountOutbound: true,
    trigPreset: "cron",
    trigName: "",
    trigCron: "0 9 * * *",
    trigAfterAmount: "5",
    trigAfterUnit: "m",
    trigCallbackId: "hook-event",
    trigCallbackSecret: "",
    trigTaskId: "",
    trigDelivery: "followUp",
    trigIsolated: false,
    trigOnce: false,
    trigPrompt: "",
    showChannelForm: false,
    chName: "",
    chPlatform: "webhook",
    chEnabled: true,
    chDefaultProjectId: "",
    chDefaultDriverId: "",
    chDefaultApproval: "",
    chDefaultExecMode: "",
    chOutboundUrl: "",
    chSecretRef: "",
    chBotTokenRef: "",
    chApiBaseUrl: "",
    chAllowedChats: "",
    chEventSubs: DEFAULT_SUBS,
};

export function BotsView({
    sidebarOpen,
    onToggleSidebar,
}: { readonly sidebarOpen?: boolean; readonly onToggleSidebar?: () => void } = {}) {
    const { client } = useHarness();
    const slice = useHarnessSelector(
        (st) => ({
            activeTab: st.ui.botsTab,
            routeSessionId: st.ui.route.sessionId,
            routeThreadId: st.ui.route.threadId,
            projects: st.server.projects,
            drivers: st.server.drivers,
            sessions: st.server.sessions,
            threads: st.server.threads,
        }),
        (a, b) =>
            a.activeTab === b.activeTab &&
            a.routeSessionId === b.routeSessionId &&
            a.projects === b.projects &&
            a.drivers === b.drivers &&
            a.sessions === b.sessions &&
            a.threads === b.threads,
    );
    const { t } = useI18n();
    const run = useRunAction();

    const [ui, setUi] = useState<BotsUiState>(INITIAL_BOTS_UI);
    const patch = (p: Partial<BotsUiState>) => setUi((prev) => ({ ...prev, ...p }));
    const activeTab = slice.activeTab;

    const projects = useMemo(() => Object.values(slice.projects), [slice.projects]);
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
        ]).then(([bots, bindings, triggers, personaEntries]) => {
            if (!alive) return;
            const personas: Record<string, SessionPersona> = {};
            for (const entry of personaEntries) if (entry) personas[entry[0]] = entry[1];
            patch({ bots, bindings, triggers, personas });
        });
        return () => {
            alive = false;
        };
    }, [client, sessionIdsKey]);

    const botSessions = useMemo(() => {
        const bSet = new Set(ui.bindings.map((b) => b.sessionId));
        const tSet = new Set(ui.triggers.map((tr) => tr.sessionId));
        return aliveSessions.filter((s) =>
            Boolean(ui.personas[s.id] || bSet.has(s.id) || tSet.has(s.id)),
        );
    }, [aliveSessions, ui.personas, ui.bindings, ui.triggers]);

    const runningCount = useMemo(
        () => ui.bots.filter((b) => b.status === "running" || (b.enabled && !b.status)).length,
        [ui.bots],
    );
    const botById = useMemo(() => new Map(ui.bots.map((b) => [b.id, b])), [ui.bots]);
    const kindLabel = (p: BotPlatform) => (p === "telegram" ? "Telegram Bot" : "HTTP Webhook");

    const toggleExpandSession = (sessId: string, title: string) => {
        if (ui.expandedSessionId === sessId) {
            return patch({
                expandedSessionId: undefined,
                mountSessionId: undefined,
                trigSessionId: undefined,
            });
        }
        const p = ui.personas[sessId];
        patch({
            expandedSessionId: sessId,
            personaName: p?.name ?? title,
            personaDesc: p?.description ?? "",
            personaPrompt: p?.systemPrompt ?? "",
            personaEnabled: p?.enabled ?? true,
            personaSavedSid: undefined,
            mountSessionId: undefined,
            trigSessionId: undefined,
        });
    };

    const createBotSession = () => {
        const projectId = ui.newProjectId || projects[0]?.id;
        const name = ui.newName.trim();
        if (!projectId || !name) return;
        void run(async () => {
            const { session } = await client.sessions.create({
                projectId,
                title: name,
                ...(ui.newDriverId ? { driverInstanceId: ui.newDriverId } : {}),
                approvalProfile: ui.newApproval,
                executionMode: ui.newExecMode,
            });
            const persona = await client.channels.setPersona({
                sessionId: session.id,
                name,
                description: ui.newDesc.trim() || null,
                systemPrompt: ui.newPrompt.trim() || null,
                enabled: true,
            });
            setUi((prev) => ({
                ...prev,
                showNewBotSession: false,
                newName: "",
                newDesc: "",
                newPrompt: "",
                expandedSessionId: session.id,
                personaName: persona.name,
                personaDesc: persona.description ?? "",
                personaPrompt: persona.systemPrompt ?? "",
                personaEnabled: persona.enabled ?? true,
                personas: { ...prev.personas, [session.id]: persona },
            }));
        }, t("Persona saved"));
    };

    const savePersona = (sessionId: string, fallbackTitle: string) =>
        void run(async () => {
            const persona = await client.channels.setPersona({
                sessionId,
                name: ui.personaName.trim() || fallbackTitle,
                description: ui.personaDesc.trim() || null,
                systemPrompt: ui.personaPrompt.trim() || null,
                enabled: ui.personaEnabled,
            });
            setUi((prev) => ({
                ...prev,
                personaSavedSid: sessionId,
                personas: { ...prev.personas, [sessionId]: persona },
            }));
        }, t("Persona saved"));

    const mountChannel = (sessionId: string) => {
        const botId = ui.mountBotId || ui.bots[0]?.id;
        if (!botId || !ui.mountChatId.trim()) return;
        void run(async () => {
            const created = await client.channels.createBinding({
                botId,
                sessionId,
                externalChatId: ui.mountChatId.trim(),
                ...(ui.mountLabel.trim() ? { label: ui.mountLabel.trim() } : {}),
                replyMode: ui.mountReplyMode,
                inboundEnabled: ui.mountInbound,
                outboundEnabled: ui.mountOutbound,
                enabled: true,
            });
            setUi((p) => ({
                ...p,
                bindings: [created, ...p.bindings],
                mountSessionId: undefined,
                mountChatId: "",
                mountLabel: "",
                mountReplyMode: "fallback",
                mountInbound: true,
                mountOutbound: true,
            }));
        });
    };

    const toggleBinding = (b: ChannelBinding, enabled: boolean) =>
        void run(async () => {
            const u = await client.channels.updateBinding({ bindingId: b.id, enabled });
            setUi((p) => ({ ...p, bindings: p.bindings.map((x) => (x.id === b.id ? u : x)) }));
        });

    const unbind = (bindingId: string) =>
        void run(async () => {
            await client.channels.deleteBinding({ bindingId });
            setUi((p) => ({ ...p, bindings: p.bindings.filter((x) => x.id !== bindingId) }));
        });

    const addTrigger = (sessionId: string) => {
        const name = ui.trigName.trim();
        if (!name) return;
        const kind: TriggerKind =
            ui.trigPreset === "cron"
                ? "cron"
                : ui.trigPreset === "timer"
                  ? "interval"
                  : ui.trigPreset === "callback"
                    ? "callback"
                    : "event";
        const mult =
            ui.trigAfterUnit === "h" ? 3_600_000 : ui.trigAfterUnit === "m" ? 60_000 : 1_000;
        const n = Number(ui.trigAfterAmount);
        void run(async () => {
            const created = await client.automation.createTrigger({
                sessionId,
                name,
                kind,
                prompt: ui.trigPrompt.trim() || name,
                isolated: ui.trigIsolated,
                once: ui.trigOnce,
                deliveryMode: ui.trigDelivery,
                ...(kind === "cron" ? { cronExpression: ui.trigCron.trim() || "0 9 * * *" } : {}),
                ...(kind === "interval"
                    ? { intervalMs: Number.isFinite(n) && n > 0 ? Math.round(n * mult) : 300_000 }
                    : {}),
                ...(kind === "callback"
                    ? {
                          callbackToken: ui.trigCallbackId.trim() || "hook-event",
                          ...(ui.trigCallbackSecret.trim()
                              ? { callbackSecret: ui.trigCallbackSecret.trim() }
                              : {}),
                      }
                    : {}),
                ...(kind === "event"
                    ? {
                          ...(ui.trigTaskId.trim() ? { taskId: ui.trigTaskId.trim() } : {}),
                          eventType: ui.trigTaskId.trim()
                              ? `task:${ui.trigTaskId.trim()}`
                              : "turn.completed",
                      }
                    : {}),
            });
            setUi((p) => ({
                ...p,
                triggers: [created, ...p.triggers],
                trigSessionId: undefined,
                trigName: "",
                trigPrompt: "",
                trigCallbackSecret: "",
                trigTaskId: "",
            }));
        });
    };

    const toggleTrig = (tr: TriggerRecord, enabled: boolean) =>
        void run(async () => {
            const u = await client.automation.updateTrigger({ triggerId: tr.id, enabled });
            setUi((p) => ({ ...p, triggers: p.triggers.map((x) => (x.id === tr.id ? u : x)) }));
        });

    const fireTrig = (triggerId: string) => {
        patch({ firingTriggerId: triggerId });
        void run(() => client.automation.fireTrigger({ triggerId })).finally(() =>
            patch({ firingTriggerId: undefined }),
        );
    };

    const delTrig = (triggerId: string) =>
        void run(async () => {
            await client.automation.deleteTrigger({ triggerId });
            setUi((p) => ({ ...p, triggers: p.triggers.filter((x) => x.id !== triggerId) }));
        });

    const openChannelEditor = (bot?: BotRecord, platform: BotPlatform = "webhook") => {
        const cfg = bot?.config;
        const subs = cfgStrList(cfg, "eventSubscriptions").filter((x): x is BotEventSubscription =>
            EVENT_SUBS.some(([k]) => k === x),
        );
        patch({
            showChannelForm: true,
            editBotId: bot?.id,
            chName: bot?.name ?? "",
            chPlatform: bot?.platform ?? platform,
            chEnabled: bot?.enabled ?? true,
            chDefaultProjectId: cfgStr(cfg, "defaultProjectId"),
            chDefaultDriverId: cfgStr(cfg, "defaultDriverInstanceId"),
            chDefaultApproval: cfgStr(cfg, "defaultApprovalProfile") as "" | ApprovalProfile,
            chDefaultExecMode: cfgStr(cfg, "defaultExecutionMode") as "" | ExecutionMode,
            chOutboundUrl: cfgStr(cfg, "outboundUrl", "webhookUrl"),
            chSecretRef: cfgStr(cfg, "secretRef", "secret"),
            chBotTokenRef: cfgStr(cfg, "botTokenRef", "token"),
            chApiBaseUrl: cfgStr(cfg, "apiBaseUrl"),
            chAllowedChats: cfgStrList(cfg, "allowedChatIds").join(", "),
            chEventSubs: bot ? subs : DEFAULT_SUBS,
        });
    };

    const saveChannel = () => {
        if (!ui.chName.trim()) return;
        const allowed = ui.chAllowedChats
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
        const config: JsonObject = {
            ...(ui.chDefaultProjectId ? { defaultProjectId: ui.chDefaultProjectId } : {}),
            ...(ui.chDefaultDriverId ? { defaultDriverInstanceId: ui.chDefaultDriverId } : {}),
            ...(ui.chDefaultApproval ? { defaultApprovalProfile: ui.chDefaultApproval } : {}),
            ...(ui.chDefaultExecMode ? { defaultExecutionMode: ui.chDefaultExecMode } : {}),
            ...(allowed.length ? { allowedChatIds: allowed } : {}),
            eventSubscriptions: ui.chEventSubs.length ? [...ui.chEventSubs] : [...DEFAULT_SUBS],
            ...(ui.chPlatform === "telegram"
                ? {
                      ...(ui.chBotTokenRef.trim() ? { botTokenRef: ui.chBotTokenRef.trim() } : {}),
                      ...(ui.chApiBaseUrl.trim() ? { apiBaseUrl: ui.chApiBaseUrl.trim() } : {}),
                  }
                : {
                      ...(ui.chOutboundUrl.trim() ? { outboundUrl: ui.chOutboundUrl.trim() } : {}),
                      ...(ui.chSecretRef.trim() ? { secretRef: ui.chSecretRef.trim() } : {}),
                  }),
        };
        void run(async () => {
            if (ui.editBotId) {
                const updated = await client.channels.updateBot({
                    botId: ui.editBotId,
                    name: ui.chName.trim(),
                    enabled: ui.chEnabled,
                    config,
                });
                setUi((p) => ({
                    ...p,
                    bots: p.bots.map((b) => (b.id === updated.id ? updated : b)),
                    showChannelForm: false,
                    editBotId: undefined,
                }));
            } else {
                const created = await client.channels.createBot({
                    name: ui.chName.trim(),
                    platform: ui.chPlatform,
                    enabled: ui.chEnabled,
                    config,
                });
                setUi((p) => ({
                    ...p,
                    bots: [created, ...p.bots],
                    showChannelForm: false,
                    editBotId: undefined,
                }));
            }
        });
    };

    const toggleBot = (bot: BotRecord, enabled: boolean) =>
        void run(async () => {
            const u = await client.channels.updateBot({ botId: bot.id, enabled });
            setUi((p) => ({ ...p, bots: p.bots.map((x) => (x.id === bot.id ? u : x)) }));
        });

    const delBot = (botId: string) =>
        void run(async () => {
            await client.channels.deleteBot({ botId });
            setUi((p) => ({ ...p, bots: p.bots.filter((x) => x.id !== botId) }));
        });

    const testBot = (botId: string) => {
        patch({ testingBotId: botId });
        void run(async () => {
            const res = await client.channels.testBot({ botId });
            setUi((p) => ({
                ...p,
                testingBotId: undefined,
                testResults: { ...p.testResults, [botId]: res },
            }));
        }).catch(() => patch({ testingBotId: undefined }));
    };

    const projOpts = useMemo(
        () => projects.map((p) => ({ value: p.id, label: p.name })),
        [projects],
    );
    const drvOpts = useMemo(
        () => [
            { value: "", label: t("Workspace default") },
            ...drivers.map((d) => ({ value: d.id, label: d.name })),
        ],
        [drivers, t],
    );
    const apprOpts = useMemo(
        () => APPROVAL_CHOICES.map(([value, label]) => ({ value, label: t(label) })),
        [t],
    );
    const execOpts = useMemo(
        () => EXEC_CHOICES.map(([value, label]) => ({ value, label: t(label) })),
        [t],
    );

    return (
        <div className={shell.botsView} data-testid="bots-view">
            <header className={shell.botsHeader}>
                <div className={shell.botsHeaderLeft}>
                    {!sidebarOpen && onToggleSidebar && (
                        <IconBtn label={t("Open navigation sidebar")} onClick={onToggleSidebar}>
                            <PanelLeftIcon size={15} />
                        </IconBtn>
                    )}
                    <div className={shell.botsHeaderTitleWrap}>
                        <div className={shell.botsHeaderTitleRow}>
                            <BotIcon size={17} />
                            <h1 className={shell.botsHeaderTitle}>{t("Bots & Channels")}</h1>
                            <Tag variant={runningCount > 0 ? "emerald" : "neutral"}>
                                {t("{count} running", { count: runningCount })}
                            </Tag>
                        </div>
                        <p className={shell.botsHeaderSub}>
                            {t(
                                "Manage autonomous Bot Sessions, mounted messaging channels, and event triggers.",
                            )}
                        </p>
                    </div>
                </div>
                <div className={shell.botsHeaderActions}>
                    <Btn
                        size="sm"
                        variant="ghost"
                        testId="bots-back-to-chat-btn"
                        icon={<ArrowLeftIcon size={13} />}
                        onClick={() => {
                            const sid = slice.routeSessionId;
                            const tid = sid
                                ? (slice.sessions[sid]?.activeThreadId ?? slice.routeThreadId)
                                : undefined;
                            client.navigate({
                                view: "chat",
                                ...(sid && tid ? { sessionId: sid, threadId: tid } : {}),
                            });
                        }}
                    >
                        {t("Back to Chat")}
                    </Btn>
                    <div className={shell.botsTabs} role="tablist" aria-label={t("Bots sections")}>
                        {(
                            [
                                ["bots", "Bot Sessions", botSessions.length],
                                ["channels", "Channels", ui.bots.length],
                            ] as const
                        ).map(([tid, lbl, cnt]) => (
                            <button
                                key={tid}
                                type="button"
                                role="tab"
                                aria-selected={activeTab === tid}
                                data-testid={`bots-tab-${tid === "bots" ? "sessions" : "channels"}`}
                                className={`${shell.botsTab}${activeTab === tid ? ` ${shell.botsTabActive}` : ""}`}
                                onClick={() => client.setBotsTab(tid)}
                            >
                                <span>{t(lbl)}</span>
                                <span className={shell.botsTabCount}>{cnt}</span>
                            </button>
                        ))}
                    </div>
                    <Btn
                        size="sm"
                        variant="primary"
                        testId={activeTab === "bots" ? "new-bot-session-btn" : "add-channel-btn"}
                        icon={<PlusIcon size={13} />}
                        onClick={() =>
                            activeTab === "bots"
                                ? patch({
                                      showNewBotSession: !ui.showNewBotSession,
                                      newProjectId: ui.newProjectId || projects[0]?.id || "",
                                  })
                                : openChannelEditor(undefined, "webhook")
                        }
                    >
                        {activeTab === "bots" ? t("New Bot Session") : t("Add Channel")}
                    </Btn>
                    <Btn
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                            client.navigate({
                                view: "chat",
                                ...(slice.routeSessionId
                                    ? { sessionId: slice.routeSessionId }
                                    : {}),
                            })
                        }
                    >
                        {t("Back to Chat")}
                    </Btn>
                </div>
            </header>

            <div className={shell.botsBody}>
                <div className={shell.botsPane}>
                    {activeTab === "bots" ? (
                        <>
                            {ui.bots.length === 0 && (
                                <div
                                    className={shell.botsBanner}
                                    data-testid="bots-no-channels-cta"
                                >
                                    <div className={shell.botsBannerCopy}>
                                        <LinkIcon size={14} className="h-muted-icon" />
                                        <span>
                                            {t(
                                                "No messaging channels configured yet. Connect Telegram, Webhook, or Discord to mount onto your Bot Sessions.",
                                            )}
                                        </span>
                                    </div>
                                    <Btn
                                        size="xs"
                                        variant="secondary"
                                        onClick={() => client.setBotsTab("channels")}
                                    >
                                        {t("Configure Channels")}
                                    </Btn>
                                </div>
                            )}

                            {ui.showNewBotSession && (
                                <div className={shell.botsCard} data-testid="bot-session-creator">
                                    <div className={shell.botsCardHead}>
                                        <h3 className={shell.botsSectionTitle}>
                                            {t("New Bot Session")}
                                        </h3>
                                        <IconBtn
                                            label={t("Close")}
                                            onClick={() => patch({ showNewBotSession: false })}
                                        >
                                            <XIcon size={14} />
                                        </IconBtn>
                                    </div>
                                    <div className={shell.botsFormGrid}>
                                        <TextFld
                                            label={t("Bot Name")}
                                            placeholder={t("Release Monitor Bot")}
                                            value={ui.newName}
                                            onChange={(newName) => patch({ newName })}
                                        />
                                        <MenuFld
                                            label={t("Project")}
                                            value={ui.newProjectId || projects[0]?.id || ""}
                                            options={projOpts}
                                            onChange={(newProjectId) => patch({ newProjectId })}
                                        />
                                        <TextFld
                                            label={t("Description")}
                                            placeholder={t("Watches CI runs and alerts team")}
                                            value={ui.newDesc}
                                            onChange={(newDesc) => patch({ newDesc })}
                                        />
                                        <MenuFld
                                            label={t("Driver")}
                                            value={ui.newDriverId}
                                            options={drvOpts}
                                            onChange={(newDriverId) => patch({ newDriverId })}
                                        />
                                        <MenuFld
                                            label={t("Permission Profile")}
                                            value={ui.newApproval}
                                            options={apprOpts}
                                            onChange={(newApproval) => patch({ newApproval })}
                                        />
                                        <MenuFld
                                            label={t("Execution Mode")}
                                            value={ui.newExecMode}
                                            options={execOpts}
                                            onChange={(newExecMode) => patch({ newExecMode })}
                                        />
                                    </div>
                                    <Field label={t("System Prompt / Persona Instructions")}>
                                        <Textarea
                                            rows={3}
                                            placeholder={t(
                                                "You are an autonomous assistant monitoring repository health...",
                                            )}
                                            value={ui.newPrompt}
                                            onChange={(e) => patch({ newPrompt: e.target.value })}
                                        />
                                    </Field>
                                    <div className={shell.botsFormActions}>
                                        <span />
                                        <div className={shell.botsRow}>
                                            <Btn
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => patch({ showNewBotSession: false })}
                                            >
                                                {t("Cancel")}
                                            </Btn>
                                            <Btn
                                                size="sm"
                                                variant="primary"
                                                onClick={createBotSession}
                                            >
                                                {t("Create Bot Session")}
                                            </Btn>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {botSessions.length === 0 ? (
                                <div
                                    className={shell.botsEmpty}
                                    data-testid="bot-sessions-empty-state"
                                >
                                    <BotIcon size={22} />
                                    <h3 className={shell.botsEmptyTitle}>
                                        {t("No Bot Sessions yet")}
                                    </h3>
                                    <p className={shell.botsEmptyDesc}>
                                        {t(
                                            "Create a persistent Bot Session or promote any thread from its Details card.",
                                        )}
                                    </p>
                                </div>
                            ) : (
                                <div className={shell.botsSessionList}>
                                    {botSessions.map((sess) => {
                                        const persona = ui.personas[sess.id];
                                        const project = slice.projects[sess.projectId];
                                        const sessBindings = ui.bindings.filter(
                                            (b) => b.sessionId === sess.id,
                                        );
                                        const sessTriggers = ui.triggers.filter(
                                            (tr) => tr.sessionId === sess.id,
                                        );
                                        const expanded = ui.expandedSessionId === sess.id;
                                        const running = sess.activeThreadId
                                            ? slice.threads[sess.activeThreadId]?.status ===
                                              "running"
                                            : false;
                                        return (
                                            <article
                                                key={sess.id}
                                                className={`${shell.botsSessionCard}${expanded ? ` ${shell.botsSessionCardExpanded}` : ""}`}
                                                data-testid={`bot-session-card-${sess.id}`}
                                            >
                                                <div className={shell.botsSessionHead}>
                                                    <button
                                                        type="button"
                                                        className={shell.botsSessionToggle}
                                                        aria-expanded={expanded}
                                                        data-testid={`bot-session-toggle-${sess.id}`}
                                                        onClick={() =>
                                                            toggleExpandSession(sess.id, sess.title)
                                                        }
                                                    >
                                                        {expanded ? (
                                                            <ChevronDownIcon size={14} />
                                                        ) : (
                                                            <ChevronRightIcon size={14} />
                                                        )}
                                                        <Dot
                                                            status={running ? "running" : "idle"}
                                                        />
                                                        <div className={shell.botsSessionSummary}>
                                                            <div className={shell.botsRow}>
                                                                <span
                                                                    className={
                                                                        shell.botsAdapterName
                                                                    }
                                                                >
                                                                    {persona?.name || sess.title}
                                                                </span>
                                                                {project && (
                                                                    <Tag>
                                                                        <FolderIcon size={10} />{" "}
                                                                        {project.name}
                                                                    </Tag>
                                                                )}
                                                                {sessBindings.map((b) => (
                                                                    <Tag key={b.id} variant="blue">
                                                                        {botById.get(b.botId)
                                                                            ? kindLabel(
                                                                                  botById.get(
                                                                                      b.botId,
                                                                                  )!.platform,
                                                                              )
                                                                            : "Channel"}
                                                                    </Tag>
                                                                ))}
                                                                {sessTriggers.length > 0 && (
                                                                    <Tag variant="violet">
                                                                        {t(
                                                                            sessTriggers.length ===
                                                                                1
                                                                                ? "{count} trigger"
                                                                                : "{count} triggers",
                                                                            {
                                                                                count: sessTriggers.length,
                                                                            },
                                                                        )}
                                                                    </Tag>
                                                                )}
                                                            </div>
                                                            {persona?.description && (
                                                                <div className={shell.botsMuted}>
                                                                    {persona.description}
                                                                </div>
                                                            )}
                                                        </div>
                                                    </button>
                                                    <Btn
                                                        size="xs"
                                                        testId={`open-bot-chat-${sess.id}`}
                                                        icon={<MessageSquareIcon size={12} />}
                                                        onClick={() =>
                                                            client.navigate({
                                                                view: "chat",
                                                                sessionId: sess.id,
                                                                ...(sess.activeThreadId
                                                                    ? {
                                                                          threadId:
                                                                              sess.activeThreadId,
                                                                      }
                                                                    : {}),
                                                            })
                                                        }
                                                    >
                                                        {t("Open Chat")}
                                                    </Btn>
                                                </div>

                                                {expanded && (
                                                    <div
                                                        className={shell.botsSessionDetail}
                                                        data-testid={`bot-session-detail-${sess.id}`}
                                                    >
                                                        <section className={shell.botsSubsection}>
                                                            <div
                                                                className={shell.botsSubsectionHead}
                                                            >
                                                                <h4
                                                                    className={
                                                                        shell.botsSubsectionTitle
                                                                    }
                                                                >
                                                                    {t("Persona & Instructions")}
                                                                </h4>
                                                                <Switch
                                                                    checked={ui.personaEnabled}
                                                                    ariaLabel={t(
                                                                        "Persona & Instructions",
                                                                    )}
                                                                    onChange={(personaEnabled) =>
                                                                        patch({ personaEnabled })
                                                                    }
                                                                />
                                                            </div>
                                                            <div className={shell.botsFormGrid}>
                                                                <TextFld
                                                                    label={t("Name")}
                                                                    value={ui.personaName}
                                                                    onChange={(personaName) =>
                                                                        patch({ personaName })
                                                                    }
                                                                />
                                                                <TextFld
                                                                    label={t("Description")}
                                                                    value={ui.personaDesc}
                                                                    onChange={(personaDesc) =>
                                                                        patch({ personaDesc })
                                                                    }
                                                                />
                                                            </div>
                                                            <Field label={t("System Prompt")}>
                                                                <Textarea
                                                                    rows={3}
                                                                    value={ui.personaPrompt}
                                                                    onChange={(e) =>
                                                                        patch({
                                                                            personaPrompt:
                                                                                e.target.value,
                                                                        })
                                                                    }
                                                                />
                                                            </Field>
                                                            <div className={shell.botsFormActions}>
                                                                {ui.personaSavedSid === sess.id ? (
                                                                    <Tag variant="emerald">
                                                                        {t("Persona saved")}
                                                                    </Tag>
                                                                ) : (
                                                                    <span />
                                                                )}
                                                                <Btn
                                                                    size="xs"
                                                                    variant="primary"
                                                                    onClick={() =>
                                                                        savePersona(
                                                                            sess.id,
                                                                            sess.title,
                                                                        )
                                                                    }
                                                                >
                                                                    {t("Save Persona")}
                                                                </Btn>
                                                            </div>
                                                        </section>

                                                        <section className={shell.botsSubsection}>
                                                            <div
                                                                className={shell.botsSubsectionHead}
                                                            >
                                                                <h4
                                                                    className={
                                                                        shell.botsSubsectionTitle
                                                                    }
                                                                >
                                                                    {t(
                                                                        "Mounted Channels ({count})",
                                                                        {
                                                                            count: sessBindings.length,
                                                                        },
                                                                    )}
                                                                </h4>
                                                                <Btn
                                                                    size="xs"
                                                                    disabled={!ui.bots.length}
                                                                    icon={<PlusIcon size={12} />}
                                                                    onClick={() =>
                                                                        patch({
                                                                            mountSessionId:
                                                                                ui.mountSessionId ===
                                                                                sess.id
                                                                                    ? undefined
                                                                                    : sess.id,
                                                                            mountBotId:
                                                                                ui.mountBotId ||
                                                                                ui.bots[0]?.id ||
                                                                                "",
                                                                        })
                                                                    }
                                                                >
                                                                    {t("Mount Channel")}
                                                                </Btn>
                                                            </div>
                                                            {ui.mountSessionId === sess.id && (
                                                                <div
                                                                    className={shell.botsInlineForm}
                                                                >
                                                                    <div
                                                                        className={
                                                                            shell.botsFormGrid
                                                                        }
                                                                    >
                                                                        <MenuFld
                                                                            label={t("Channel")}
                                                                            value={
                                                                                ui.mountBotId ||
                                                                                ui.bots[0]?.id ||
                                                                                ""
                                                                            }
                                                                            options={ui.bots.map(
                                                                                (b) => ({
                                                                                    value: b.id,
                                                                                    label: b.name,
                                                                                    description:
                                                                                        kindLabel(
                                                                                            b.platform,
                                                                                        ),
                                                                                }),
                                                                            )}
                                                                            onChange={(
                                                                                mountBotId,
                                                                            ) =>
                                                                                patch({
                                                                                    mountBotId,
                                                                                })
                                                                            }
                                                                        />
                                                                        <TextFld
                                                                            label={t(
                                                                                "Binding Label",
                                                                            )}
                                                                            placeholder={t(
                                                                                "e.g. Ops Group",
                                                                            )}
                                                                            value={ui.mountLabel}
                                                                            onChange={(
                                                                                mountLabel,
                                                                            ) =>
                                                                                patch({
                                                                                    mountLabel,
                                                                                })
                                                                            }
                                                                        />
                                                                        <TextFld
                                                                            label={t(
                                                                                "Target Chat ID",
                                                                            )}
                                                                            dir="ltr"
                                                                            placeholder="-100123456 or ops"
                                                                            value={ui.mountChatId}
                                                                            onChange={(
                                                                                mountChatId,
                                                                            ) =>
                                                                                patch({
                                                                                    mountChatId,
                                                                                })
                                                                            }
                                                                        />
                                                                        <MenuFld
                                                                            label={t("Reply Mode")}
                                                                            value={
                                                                                ui.mountReplyMode
                                                                            }
                                                                            options={REPLY_CHOICES.map(
                                                                                ([v, l]) => ({
                                                                                    value: v,
                                                                                    label: t(l),
                                                                                }),
                                                                            )}
                                                                            onChange={(
                                                                                mountReplyMode,
                                                                            ) =>
                                                                                patch({
                                                                                    mountReplyMode,
                                                                                })
                                                                            }
                                                                        />
                                                                    </div>
                                                                    <div className={shell.botsRow}>
                                                                        <Switch
                                                                            checked={
                                                                                ui.mountInbound
                                                                            }
                                                                            label={t("Inbound")}
                                                                            onChange={(
                                                                                mountInbound,
                                                                            ) =>
                                                                                patch({
                                                                                    mountInbound,
                                                                                })
                                                                            }
                                                                        />
                                                                        <Switch
                                                                            checked={
                                                                                ui.mountOutbound
                                                                            }
                                                                            label={t("Outbound")}
                                                                            onChange={(
                                                                                mountOutbound,
                                                                            ) =>
                                                                                patch({
                                                                                    mountOutbound,
                                                                                })
                                                                            }
                                                                        />
                                                                    </div>
                                                                    <div
                                                                        className={
                                                                            shell.botsFormActions
                                                                        }
                                                                    >
                                                                        <span />
                                                                        <div
                                                                            className={
                                                                                shell.botsRow
                                                                            }
                                                                        >
                                                                            <Btn
                                                                                size="xs"
                                                                                variant="ghost"
                                                                                onClick={() =>
                                                                                    patch({
                                                                                        mountSessionId:
                                                                                            undefined,
                                                                                    })
                                                                                }
                                                                            >
                                                                                {t("Cancel")}
                                                                            </Btn>
                                                                            <Btn
                                                                                size="xs"
                                                                                variant="primary"
                                                                                onClick={() =>
                                                                                    mountChannel(
                                                                                        sess.id,
                                                                                    )
                                                                                }
                                                                            >
                                                                                {t("Save Binding")}
                                                                            </Btn>
                                                                        </div>
                                                                    </div>
                                                                </div>
                                                            )}
                                                            {!sessBindings.length ? (
                                                                <div className={shell.botsMuted}>
                                                                    {t(
                                                                        "No channels mounted to this session.",
                                                                    )}
                                                                </div>
                                                            ) : (
                                                                <div className={shell.botsList}>
                                                                    {sessBindings.map((b) => {
                                                                        const ch = botById.get(
                                                                            b.botId,
                                                                        );
                                                                        const lbl =
                                                                            b.label ||
                                                                            ch?.name ||
                                                                            b.botId;
                                                                        return (
                                                                            <div
                                                                                key={b.id}
                                                                                className={
                                                                                    shell.botsListRow
                                                                                }
                                                                            >
                                                                                <div
                                                                                    className={
                                                                                        shell.botsListRowMain
                                                                                    }
                                                                                >
                                                                                    <span
                                                                                        className={
                                                                                            shell.botsListRowTitle
                                                                                        }
                                                                                    >
                                                                                        {lbl}
                                                                                    </span>
                                                                                    {ch && (
                                                                                        <Tag>
                                                                                            {kindLabel(
                                                                                                ch.platform,
                                                                                            )}
                                                                                        </Tag>
                                                                                    )}
                                                                                    <Tag mono>
                                                                                        {
                                                                                            b.externalChatId
                                                                                        }
                                                                                    </Tag>
                                                                                    <Tag>
                                                                                        {b.replyMode ??
                                                                                            "fallback"}
                                                                                    </Tag>
                                                                                </div>
                                                                                <div
                                                                                    className={
                                                                                        shell.botsRow
                                                                                    }
                                                                                >
                                                                                    <Switch
                                                                                        checked={
                                                                                            b.enabled
                                                                                        }
                                                                                        ariaLabel={
                                                                                            lbl
                                                                                        }
                                                                                        onChange={(
                                                                                            en,
                                                                                        ) =>
                                                                                            toggleBinding(
                                                                                                b,
                                                                                                en,
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                    <ConfirmButton
                                                                                        iconOnly
                                                                                        confirmLabel={t(
                                                                                            "Confirm Remove",
                                                                                        )}
                                                                                        onConfirm={() =>
                                                                                            unbind(
                                                                                                b.id,
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </div>
                                                                            </div>
                                                                        );
                                                                    })}
                                                                </div>
                                                            )}
                                                        </section>

                                                        <section className={shell.botsSubsection}>
                                                            <div
                                                                className={shell.botsSubsectionHead}
                                                            >
                                                                <h4
                                                                    className={
                                                                        shell.botsSubsectionTitle
                                                                    }
                                                                >
                                                                    {t("Triggers ({count})", {
                                                                        count: sessTriggers.length,
                                                                    })}
                                                                </h4>
                                                                <Btn
                                                                    size="xs"
                                                                    icon={<ZapIcon size={12} />}
                                                                    onClick={() =>
                                                                        patch({
                                                                            trigSessionId:
                                                                                ui.trigSessionId ===
                                                                                sess.id
                                                                                    ? undefined
                                                                                    : sess.id,
                                                                            trigPreset: "cron",
                                                                            trigOnce: false,
                                                                        })
                                                                    }
                                                                >
                                                                    {t("Add Trigger")}
                                                                </Btn>
                                                            </div>
                                                            {ui.trigSessionId === sess.id && (
                                                                <div
                                                                    className={shell.botsInlineForm}
                                                                >
                                                                    <div
                                                                        className={
                                                                            shell.botsPresetRow
                                                                        }
                                                                    >
                                                                        {TRIGGER_PRESETS.map(
                                                                            ([pid, pl]) => (
                                                                                <button
                                                                                    key={pid}
                                                                                    type="button"
                                                                                    className={`${shell.botsPresetBtn}${ui.trigPreset === pid ? ` ${shell.botsPresetBtnActive}` : ""}`}
                                                                                    onClick={() =>
                                                                                        patch({
                                                                                            trigPreset:
                                                                                                pid,
                                                                                            trigOnce:
                                                                                                pid ===
                                                                                                "timer",
                                                                                        })
                                                                                    }
                                                                                >
                                                                                    {t(pl)}
                                                                                </button>
                                                                            ),
                                                                        )}
                                                                    </div>
                                                                    <div
                                                                        className={
                                                                            shell.botsFormGrid
                                                                        }
                                                                    >
                                                                        <TextFld
                                                                            label={t("Label")}
                                                                            placeholder="Morning CI Summary"
                                                                            value={ui.trigName}
                                                                            onChange={(trigName) =>
                                                                                patch({ trigName })
                                                                            }
                                                                        />
                                                                        {ui.trigPreset ===
                                                                            "cron" && (
                                                                            <TextFld
                                                                                label={t(
                                                                                    "Cron Expression",
                                                                                )}
                                                                                dir="ltr"
                                                                                placeholder="0 9 * * *"
                                                                                value={ui.trigCron}
                                                                                onChange={(
                                                                                    trigCron,
                                                                                ) =>
                                                                                    patch({
                                                                                        trigCron,
                                                                                    })
                                                                                }
                                                                            />
                                                                        )}
                                                                        {ui.trigPreset ===
                                                                            "timer" && (
                                                                            <Field
                                                                                label={t("Delay")}
                                                                            >
                                                                                <div
                                                                                    className={
                                                                                        shell.botsTimerRow
                                                                                    }
                                                                                >
                                                                                    <Input
                                                                                        dir="ltr"
                                                                                        value={
                                                                                            ui.trigAfterAmount
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            patch({
                                                                                                trigAfterAmount:
                                                                                                    e
                                                                                                        .target
                                                                                                        .value,
                                                                                            })
                                                                                        }
                                                                                    />
                                                                                    <SelectMenu
                                                                                        value={
                                                                                            ui.trigAfterUnit
                                                                                        }
                                                                                        ariaLabel={t(
                                                                                            "Delay",
                                                                                        )}
                                                                                        options={[
                                                                                            {
                                                                                                value: "s",
                                                                                                label: t(
                                                                                                    "seconds",
                                                                                                ),
                                                                                            },
                                                                                            {
                                                                                                value: "m",
                                                                                                label: t(
                                                                                                    "minutes",
                                                                                                ),
                                                                                            },
                                                                                            {
                                                                                                value: "h",
                                                                                                label: t(
                                                                                                    "hours",
                                                                                                ),
                                                                                            },
                                                                                        ]}
                                                                                        onChange={(
                                                                                            trigAfterUnit,
                                                                                        ) =>
                                                                                            patch({
                                                                                                trigAfterUnit,
                                                                                            })
                                                                                        }
                                                                                    />
                                                                                </div>
                                                                            </Field>
                                                                        )}
                                                                        {ui.trigPreset ===
                                                                            "callback" && (
                                                                            <>
                                                                                <TextFld
                                                                                    label={t(
                                                                                        "Callback ID",
                                                                                    )}
                                                                                    dir="ltr"
                                                                                    placeholder="gh-release"
                                                                                    value={
                                                                                        ui.trigCallbackId
                                                                                    }
                                                                                    onChange={(
                                                                                        trigCallbackId,
                                                                                    ) =>
                                                                                        patch({
                                                                                            trigCallbackId,
                                                                                        })
                                                                                    }
                                                                                />
                                                                                <TextFld
                                                                                    label={t(
                                                                                        "Callback Secret (optional)",
                                                                                    )}
                                                                                    dir="ltr"
                                                                                    placeholder="CALLBACK_SECRET"
                                                                                    value={
                                                                                        ui.trigCallbackSecret
                                                                                    }
                                                                                    onChange={(
                                                                                        trigCallbackSecret,
                                                                                    ) =>
                                                                                        patch({
                                                                                            trigCallbackSecret,
                                                                                        })
                                                                                    }
                                                                                />
                                                                            </>
                                                                        )}
                                                                        {ui.trigPreset ===
                                                                            "watcher" && (
                                                                            <TextFld
                                                                                label={t("Task ID")}
                                                                                dir="ltr"
                                                                                placeholder="build-task-1"
                                                                                value={
                                                                                    ui.trigTaskId
                                                                                }
                                                                                onChange={(
                                                                                    trigTaskId,
                                                                                ) =>
                                                                                    patch({
                                                                                        trigTaskId,
                                                                                    })
                                                                                }
                                                                            />
                                                                        )}
                                                                        <MenuFld
                                                                            label={t("Delivery")}
                                                                            value={ui.trigDelivery}
                                                                            options={[
                                                                                {
                                                                                    value: "followUp",
                                                                                    label: t(
                                                                                        "Follow-up (queue)",
                                                                                    ),
                                                                                },
                                                                                {
                                                                                    value: "steer",
                                                                                    label: t(
                                                                                        "Steer active run",
                                                                                    ),
                                                                                },
                                                                            ]}
                                                                            onChange={(
                                                                                trigDelivery,
                                                                            ) =>
                                                                                patch({
                                                                                    trigDelivery,
                                                                                })
                                                                            }
                                                                        />
                                                                        <MenuFld
                                                                            label={t("Context")}
                                                                            value={
                                                                                ui.trigIsolated
                                                                                    ? "isolated"
                                                                                    : "shared"
                                                                            }
                                                                            options={[
                                                                                {
                                                                                    value: "shared",
                                                                                    label: t(
                                                                                        "Shared session context",
                                                                                    ),
                                                                                },
                                                                                {
                                                                                    value: "isolated",
                                                                                    label: t(
                                                                                        "Isolated branch per fire",
                                                                                    ),
                                                                                },
                                                                            ]}
                                                                            onChange={(v) =>
                                                                                patch({
                                                                                    trigIsolated:
                                                                                        v ===
                                                                                        "isolated",
                                                                                })
                                                                            }
                                                                        />
                                                                    </div>
                                                                    <Field
                                                                        label={t(
                                                                            "Prompt (optional)",
                                                                        )}
                                                                    >
                                                                        <Textarea
                                                                            rows={2}
                                                                            placeholder={t(
                                                                                "Prompt injected when trigger fires...",
                                                                            )}
                                                                            value={ui.trigPrompt}
                                                                            onChange={(e) =>
                                                                                patch({
                                                                                    trigPrompt:
                                                                                        e.target
                                                                                            .value,
                                                                                })
                                                                            }
                                                                        />
                                                                    </Field>
                                                                    <div
                                                                        className={
                                                                            shell.botsFormActions
                                                                        }
                                                                    >
                                                                        <Switch
                                                                            checked={ui.trigOnce}
                                                                            label={t("Fire once")}
                                                                            onChange={(trigOnce) =>
                                                                                patch({ trigOnce })
                                                                            }
                                                                        />
                                                                        <div
                                                                            className={
                                                                                shell.botsRow
                                                                            }
                                                                        >
                                                                            <Btn
                                                                                size="xs"
                                                                                variant="ghost"
                                                                                onClick={() =>
                                                                                    patch({
                                                                                        trigSessionId:
                                                                                            undefined,
                                                                                    })
                                                                                }
                                                                            >
                                                                                {t("Cancel")}
                                                                            </Btn>
                                                                            <Btn
                                                                                size="xs"
                                                                                variant="primary"
                                                                                onClick={() =>
                                                                                    addTrigger(
                                                                                        sess.id,
                                                                                    )
                                                                                }
                                                                            >
                                                                                {t(
                                                                                    "Create Trigger",
                                                                                )}
                                                                            </Btn>
                                                                        </div>
                                                                    </div>
                                                                </div>
                                                            )}
                                                            {!sessTriggers.length ? (
                                                                <div className={shell.botsMuted}>
                                                                    {t(
                                                                        "No triggers configured on this session.",
                                                                    )}
                                                                </div>
                                                            ) : (
                                                                <div className={shell.botsList}>
                                                                    {sessTriggers.map((tr) => {
                                                                        const detail =
                                                                            formatTriggerSummary(
                                                                                tr,
                                                                            );
                                                                        const cbUrl =
                                                                            tr.callbackToken
                                                                                ? buildCallbackUrl(
                                                                                      tr.callbackToken,
                                                                                  )
                                                                                : "";
                                                                        return (
                                                                            <div
                                                                                key={tr.id}
                                                                                className={
                                                                                    shell.botsTriggerRow
                                                                                }
                                                                            >
                                                                                <div
                                                                                    className={
                                                                                        shell.botsListRow
                                                                                    }
                                                                                >
                                                                                    <div
                                                                                        className={
                                                                                            shell.botsListRowMain
                                                                                        }
                                                                                    >
                                                                                        <ClockIcon
                                                                                            size={
                                                                                                12
                                                                                            }
                                                                                        />
                                                                                        <span
                                                                                            className={
                                                                                                shell.botsListRowTitle
                                                                                            }
                                                                                        >
                                                                                            {
                                                                                                tr.name
                                                                                            }
                                                                                        </span>
                                                                                        <Tag variant="violet">
                                                                                            {
                                                                                                tr.kind
                                                                                            }
                                                                                        </Tag>
                                                                                        {detail && (
                                                                                            <code
                                                                                                className={
                                                                                                    shell.botsMonoMuted
                                                                                                }
                                                                                            >
                                                                                                {
                                                                                                    detail
                                                                                                }
                                                                                            </code>
                                                                                        )}
                                                                                    </div>
                                                                                    <div
                                                                                        className={
                                                                                            shell.botsRow
                                                                                        }
                                                                                    >
                                                                                        <Switch
                                                                                            checked={
                                                                                                tr.enabled
                                                                                            }
                                                                                            ariaLabel={
                                                                                                tr.name
                                                                                            }
                                                                                            onChange={(
                                                                                                en,
                                                                                            ) =>
                                                                                                toggleTrig(
                                                                                                    tr,
                                                                                                    en,
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                        <Btn
                                                                                            size="xs"
                                                                                            disabled={
                                                                                                ui.firingTriggerId ===
                                                                                                tr.id
                                                                                            }
                                                                                            icon={
                                                                                                <PlayIcon
                                                                                                    size={
                                                                                                        10
                                                                                                    }
                                                                                                />
                                                                                            }
                                                                                            onClick={() =>
                                                                                                fireTrig(
                                                                                                    tr.id,
                                                                                                )
                                                                                            }
                                                                                        >
                                                                                            {t(
                                                                                                "Fire Now",
                                                                                            )}
                                                                                        </Btn>
                                                                                        <ConfirmButton
                                                                                            iconOnly
                                                                                            confirmLabel={t(
                                                                                                "Confirm Delete",
                                                                                            )}
                                                                                            onConfirm={() =>
                                                                                                delTrig(
                                                                                                    tr.id,
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                    </div>
                                                                                </div>
                                                                                {cbUrl && (
                                                                                    <div
                                                                                        className={
                                                                                            shell.botsCallbackStrip
                                                                                        }
                                                                                    >
                                                                                        <code
                                                                                            className={
                                                                                                shell.botsCallbackUrl
                                                                                            }
                                                                                        >
                                                                                            {cbUrl}
                                                                                        </code>
                                                                                        <div
                                                                                            className={
                                                                                                shell.botsRow
                                                                                            }
                                                                                        >
                                                                                            <CopyButton
                                                                                                text={
                                                                                                    cbUrl
                                                                                                }
                                                                                                label={t(
                                                                                                    "Copy Callback URL",
                                                                                                )}
                                                                                                copiedLabel={t(
                                                                                                    "Copied!",
                                                                                                )}
                                                                                                variant="secondary"
                                                                                                iconSize={
                                                                                                    11
                                                                                                }
                                                                                            />
                                                                                            <CopyButton
                                                                                                text={buildCallbackCurl(
                                                                                                    cbUrl,
                                                                                                    Boolean(
                                                                                                        tr.callbackSecret,
                                                                                                    ),
                                                                                                )}
                                                                                                label={t(
                                                                                                    "Copy curl",
                                                                                                )}
                                                                                                copiedLabel={t(
                                                                                                    "Copied!",
                                                                                                )}
                                                                                                variant="ghost"
                                                                                                iconSize={
                                                                                                    11
                                                                                                }
                                                                                            />
                                                                                        </div>
                                                                                    </div>
                                                                                )}
                                                                            </div>
                                                                        );
                                                                    })}
                                                                </div>
                                                            )}
                                                        </section>
                                                    </div>
                                                )}
                                            </article>
                                        );
                                    })}
                                </div>
                            )}
                        </>
                    ) : (
                        <>
                            {ui.showChannelForm && (
                                <div className={shell.botsCard} data-testid="bots-editor-panel">
                                    <div className={shell.botsCardHead}>
                                        <h3 className={shell.botsSectionTitle}>
                                            {ui.editBotId ? t("Edit Channel") : t("New Channel")}
                                        </h3>
                                        <IconBtn
                                            label={t("Close")}
                                            onClick={() =>
                                                patch({
                                                    showChannelForm: false,
                                                    editBotId: undefined,
                                                })
                                            }
                                        >
                                            <XIcon size={14} />
                                        </IconBtn>
                                    </div>
                                    <div className={shell.botsFormGrid}>
                                        <TextFld
                                            label={t("Name")}
                                            placeholder="Deploy Notifications Webhook"
                                            value={ui.chName}
                                            onChange={(chName) => patch({ chName })}
                                        />
                                        <MenuFld
                                            label={t("Adapter")}
                                            value={ui.chPlatform}
                                            disabled={Boolean(ui.editBotId)}
                                            options={[
                                                { value: "webhook", label: "HTTP Webhook" },
                                                { value: "telegram", label: "Telegram Bot" },
                                            ]}
                                            onChange={(chPlatform) => patch({ chPlatform })}
                                        />
                                        <MenuFld
                                            label={t("Default Project")}
                                            value={ui.chDefaultProjectId}
                                            options={[
                                                { value: "", label: t("No default project") },
                                                ...projOpts,
                                            ]}
                                            onChange={(chDefaultProjectId) =>
                                                patch({ chDefaultProjectId })
                                            }
                                        />
                                        <MenuFld
                                            label={t("Default Driver")}
                                            value={ui.chDefaultDriverId}
                                            options={drvOpts}
                                            onChange={(chDefaultDriverId) =>
                                                patch({ chDefaultDriverId })
                                            }
                                        />
                                        <MenuFld
                                            label={t("Permission Profile")}
                                            value={ui.chDefaultApproval}
                                            options={[
                                                { value: "", label: t("Inherit default") },
                                                ...apprOpts,
                                            ]}
                                            onChange={(chDefaultApproval) =>
                                                patch({ chDefaultApproval })
                                            }
                                        />
                                        <MenuFld
                                            label={t("Execution Mode")}
                                            value={ui.chDefaultExecMode}
                                            options={[
                                                { value: "", label: t("Inherit default") },
                                                ...execOpts,
                                            ]}
                                            onChange={(chDefaultExecMode) =>
                                                patch({ chDefaultExecMode })
                                            }
                                        />
                                    </div>
                                    {ui.chPlatform === "webhook" ? (
                                        <div className={shell.botsFormSection}>
                                            <div className={shell.botsFormGrid}>
                                                <TextFld
                                                    label={t("Outbound Webhook URL")}
                                                    dir="ltr"
                                                    placeholder="https://hooks.example.com/harness"
                                                    value={ui.chOutboundUrl}
                                                    onChange={(chOutboundUrl) =>
                                                        patch({ chOutboundUrl })
                                                    }
                                                />
                                                <TextFld
                                                    label={t("Shared Secret (env var or value)")}
                                                    dir="ltr"
                                                    placeholder="HARNESS_WEBHOOK_SECRET"
                                                    value={ui.chSecretRef}
                                                    onChange={(chSecretRef) =>
                                                        patch({ chSecretRef })
                                                    }
                                                />
                                            </div>
                                            <BotWebhookBox botId={ui.editBotId} compact />
                                        </div>
                                    ) : (
                                        <div
                                            className={shell.botsFormSection}
                                            data-testid="telegram-settings-section"
                                        >
                                            <h4 className={shell.botsSubsectionTitle}>
                                                {t("Telegram Settings")}
                                            </h4>
                                            <div className={shell.botsFormGrid}>
                                                <TextFld
                                                    label={t("Bot Token (env var or value)")}
                                                    dir="ltr"
                                                    placeholder="TELEGRAM_BOT_TOKEN"
                                                    value={ui.chBotTokenRef}
                                                    onChange={(chBotTokenRef) =>
                                                        patch({ chBotTokenRef })
                                                    }
                                                />
                                                <TextFld
                                                    label={t("API Base URL (optional)")}
                                                    dir="ltr"
                                                    placeholder="https://api.telegram.org"
                                                    value={ui.chApiBaseUrl}
                                                    onChange={(chApiBaseUrl) =>
                                                        patch({ chApiBaseUrl })
                                                    }
                                                />
                                            </div>
                                            <div className={shell.botsMuted}>
                                                {t(
                                                    "Tip: Get your numeric chat ID from @userinfobot or @RawDataBot.",
                                                )}
                                            </div>
                                        </div>
                                    )}
                                    <TextFld
                                        label={t("Allowed Chat IDs (comma separated)")}
                                        dir="ltr"
                                        placeholder="123456789, -100987654321"
                                        value={ui.chAllowedChats}
                                        onChange={(chAllowedChats) => patch({ chAllowedChats })}
                                    />
                                    <div className={shell.botsSubsGrid}>
                                        {EVENT_SUBS.map(([subId, label, desc]) => (
                                            <div key={subId} className={shell.botsSubCard}>
                                                <Switch
                                                    checked={ui.chEventSubs.includes(subId)}
                                                    label={t(label)}
                                                    description={t(desc)}
                                                    onChange={(on) =>
                                                        patch({
                                                            chEventSubs: on
                                                                ? [...ui.chEventSubs, subId]
                                                                : ui.chEventSubs.filter(
                                                                      (x) => x !== subId,
                                                                  ),
                                                        })
                                                    }
                                                />
                                            </div>
                                        ))}
                                    </div>
                                    <div className={shell.botsFormActions}>
                                        <Switch
                                            checked={ui.chEnabled}
                                            label={t("Enable channel")}
                                            onChange={(chEnabled) => patch({ chEnabled })}
                                        />
                                        <div className={shell.botsRow}>
                                            <Btn
                                                size="sm"
                                                variant="ghost"
                                                onClick={() =>
                                                    patch({
                                                        showChannelForm: false,
                                                        editBotId: undefined,
                                                    })
                                                }
                                            >
                                                {t("Cancel")}
                                            </Btn>
                                            <Btn size="sm" variant="primary" onClick={saveChannel}>
                                                {ui.editBotId
                                                    ? t("Save Channel")
                                                    : t("Create Channel")}
                                            </Btn>
                                        </div>
                                    </div>
                                </div>
                            )}

                            <section className={shell.botsSection}>
                                <h2 className={shell.botsSectionTitle}>
                                    {t("Configured Channels ({count})", { count: ui.bots.length })}
                                </h2>
                                {!ui.bots.length ? (
                                    <div className={shell.botsEmpty} data-testid="bots-empty-state">
                                        <GlobeIcon size={20} />
                                        <p className={shell.botsEmptyDesc}>
                                            {t("No messaging channels configured yet.")}
                                        </p>
                                    </div>
                                ) : (
                                    <div className={shell.botsCardsGrid}>
                                        {ui.bots.map((bot) => {
                                            const res = ui.testResults[bot.id];
                                            const status: BotRuntimeStatus =
                                                bot.status ?? (bot.enabled ? "running" : "stopped");
                                            const [badgeVar, badgeLbl] = STATUS_BADGE[status];
                                            const defProj = cfgStr(bot.config, "defaultProjectId")
                                                ? slice.projects[
                                                      cfgStr(bot.config, "defaultProjectId")
                                                  ]
                                                : undefined;
                                            const defAppr = cfgStr(
                                                bot.config,
                                                "defaultApprovalProfile",
                                            ) as ApprovalProfile | "";
                                            const defExec = cfgStr(
                                                bot.config,
                                                "defaultExecutionMode",
                                            ) as ExecutionMode | "";
                                            return (
                                                <article
                                                    key={bot.id}
                                                    className={shell.botsCard}
                                                    data-testid={`bot-card-${bot.id}`}
                                                >
                                                    <div className={shell.botsCardHead}>
                                                        <div className={shell.botsRow}>
                                                            <span className={shell.botsAdapterName}>
                                                                {bot.name}
                                                            </span>
                                                            <Tag>{kindLabel(bot.platform)}</Tag>
                                                            <Tag variant={badgeVar}>
                                                                {t(badgeLbl)}
                                                            </Tag>
                                                        </div>
                                                        <Switch
                                                            checked={bot.enabled}
                                                            ariaLabel={bot.name}
                                                            onChange={(en) => toggleBot(bot, en)}
                                                        />
                                                    </div>
                                                    <div className={shell.botsCardMeta}>
                                                        {defProj && (
                                                            <span>
                                                                <FolderIcon size={11} />{" "}
                                                                {defProj.name}
                                                            </span>
                                                        )}
                                                        {defAppr && (
                                                            <span>
                                                                <ShieldIcon size={11} />{" "}
                                                                {formatApprovalProfileLabel(
                                                                    defAppr,
                                                                )}
                                                            </span>
                                                        )}
                                                        {defExec && (
                                                            <span>
                                                                {formatExecutionModeLabel(
                                                                    defExec,
                                                                    "long",
                                                                )}
                                                            </span>
                                                        )}
                                                        <span className={shell.botsMonoMuted}>
                                                            ↓{bot.messagesIn ?? 0} ↑
                                                            {bot.messagesOut ?? 0}
                                                        </span>
                                                        {bot.lastError && (
                                                            <span className={shell.botsErrInline}>
                                                                {bot.lastError}
                                                            </span>
                                                        )}
                                                    </div>
                                                    {bot.platform === "webhook" && (
                                                        <BotWebhookBox botId={bot.id} compact />
                                                    )}
                                                    {bot.recentDeliveries && (
                                                        <BotDeliveriesBox
                                                            botId={bot.id}
                                                            deliveries={bot.recentDeliveries}
                                                        />
                                                    )}
                                                    {res && (
                                                        <div
                                                            className={`${shell.botsTestResult} ${res.ok ? shell.botsTestResultOk : shell.botsTestResultFail}`}
                                                        >
                                                            {res.detail ||
                                                                (res.ok
                                                                    ? t("Test passed")
                                                                    : t("Test failed"))}
                                                        </div>
                                                    )}
                                                    <div className={shell.botsCardFooter}>
                                                        <Btn
                                                            size="xs"
                                                            disabled={ui.testingBotId === bot.id}
                                                            icon={<RefreshIcon size={11} />}
                                                            onClick={() => testBot(bot.id)}
                                                        >
                                                            {t("Test")}
                                                        </Btn>
                                                        <Btn
                                                            size="xs"
                                                            variant="ghost"
                                                            icon={<PencilIcon size={11} />}
                                                            onClick={() => openChannelEditor(bot)}
                                                        >
                                                            {t("Edit")}
                                                        </Btn>
                                                        <ConfirmButton
                                                            label={t("Delete")}
                                                            confirmLabel={t("Confirm Delete")}
                                                            variant="ghost"
                                                            icon={<TrashIcon size={11} />}
                                                            onConfirm={() => delBot(bot.id)}
                                                        />
                                                    </div>
                                                </article>
                                            );
                                        })}
                                    </div>
                                )}
                            </section>

                            <section className={shell.botsSection}>
                                <h2 className={shell.botsSectionTitle}>
                                    {t("Available Channel Adapters")}
                                </h2>
                                <div className={shell.botsAdaptersGrid}>
                                    {CHANNEL_ADAPTERS.map(
                                        ([id, platform, label, desc, implemented, approvals]) => (
                                            <div
                                                key={id}
                                                className={`${shell.botsAdapterCard}${implemented ? "" : ` ${shell.botsAdapterCardPlanned}`}`}
                                                data-testid={`bot-adapter-${id}`}
                                            >
                                                <div className={shell.botsAdapterHead}>
                                                    <span className={shell.botsAdapterName}>
                                                        {label}
                                                    </span>
                                                    <Tag
                                                        variant={
                                                            implemented ? "emerald" : "neutral"
                                                        }
                                                    >
                                                        {t(implemented ? "Ready" : "Planned")}
                                                    </Tag>
                                                </div>
                                                <p className={shell.botsAdapterDesc}>{desc}</p>
                                                <div className={shell.botsAdapterCaps}>
                                                    <Tag>{t("Inbound")}</Tag>
                                                    <Tag>{t("Outbound")}</Tag>
                                                    {approvals && <Tag>{t("Approvals")}</Tag>}
                                                </div>
                                                <Btn
                                                    size="xs"
                                                    variant="secondary"
                                                    className={shell.botsAdapterBtn}
                                                    disabled={!implemented}
                                                    icon={<PlusIcon size={11} />}
                                                    onClick={() =>
                                                        platform &&
                                                        openChannelEditor(undefined, platform)
                                                    }
                                                >
                                                    {t("Configure")}
                                                </Btn>
                                            </div>
                                        ),
                                    )}
                                </div>
                            </section>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
