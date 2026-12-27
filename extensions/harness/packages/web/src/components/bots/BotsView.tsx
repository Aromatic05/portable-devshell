import { formatEventMatcherSummary } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { resolveBaseUrlFromHref } from "../../lib/endpoint.js";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import "../../styles/bots.css";
import type { BadgeVariant } from "../ui/Badge.js";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    APPROVAL_OPTS,
    Btn,
    buildDriverMenuOptions,
    ConfirmButton,
    CopyButton,
    EndpointCopyBox,
    EXEC_OPTS,
    FieldGrid,
    FieldRow,
    fld,
    IconBtn,
    menuFld,
    mkOpts,
    parseCommaList,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
} from "../ui/Primitives.js";
import { Switch } from "../ui/Switch.js";

export interface CreateBotSessionInput {
    readonly projectId: string;
    readonly name: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly approvalProfile?: C.ApprovalProfile;
    readonly executionMode?: C.ExecutionMode;
}
export interface UpsertTriggerInput {
    readonly id?: string;
    readonly threadId: string;
    readonly label: string;
    readonly enabled?: boolean;
    readonly once?: boolean;
    readonly match?: C.EventWaitMatchMode;
    readonly matchers: readonly C.EventMatcher[];
    readonly deliveryMode?: C.InteractMode;
    readonly contextMode?: C.TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
}
export interface UpsertChannelBindingInput {
    readonly id?: string;
    readonly threadId: string;
    readonly channelId: string;
    readonly label?: string;
    readonly targetChatId?: string;
    readonly allowedChatIds?: readonly string[];
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly replyMode?: C.ChannelReplyMode;
}
export interface BotsViewProps {
    bots: readonly C.BotStatusEntry[];
    botAdapters: readonly C.BotAdapterDescriptor[];
    projects: readonly C.ProjectRecord[];
    drivers: readonly C.DriverStatusEntry[];
    botThreads: readonly C.ThreadRecord[];
    allThreads?: readonly C.ThreadRecord[];
    triggers?: readonly C.TriggerRecord[];
    channelBindings?: readonly C.SessionChannelBinding[];
    initialTab?: "sessions" | "channels";
    initialSelectedSessionId?: string;
    onCreateBotSession?: (input: CreateBotSessionInput) => Promise<string | undefined>;
    onUpdateThreadBot?: (
        threadId: string,
        patch: { title?: string; isBot?: boolean; botPersona?: C.BotPersona | null },
    ) => Promise<void>;
    onUpsertTrigger?: (input: UpsertTriggerInput) => Promise<void>;
    onDeleteTrigger?: (triggerId: string) => Promise<void>;
    onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => Promise<void>;
    onFireTrigger?: (triggerId: string) => Promise<void>;
    onUpsertChannelBinding?: (input: UpsertChannelBindingInput) => Promise<void>;
    onDeleteChannelBinding?: (bindingId: string) => Promise<void>;
    onUpsertBot: (
        bot: Omit<C.BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string },
    ) => Promise<void>;
    onDeleteBot: (botId: string) => Promise<void>;
    onSetBotEnabled: (botId: string, enabled: boolean) => Promise<void>;
    onTestBot: (botId: string) => Promise<C.JsonValue>;
    onSelectThread: (threadId: string) => void;
    onOpenMobileSidebar?: () => void;
    onBackToThreads?: () => void;
}

type TriggerPresetId = "cron" | "timer" | "callback" | "watcher";
const EVENT_SUBS: ReadonlyArray<readonly [C.BotEventSubscription, string, string]> = [
    ["turn.completed", "Turn completed", "Send final summary when an agent turn finishes"],
    ["approval.requested", "Approval requested", "Notify when a tool call waits for user approval"],
    ["turn.failed", "Turn failed", "Alert when a turn aborts or fails with an error"],
];
const DEFAULT_SUBS: readonly C.BotEventSubscription[] = EVENT_SUBS.map(([k]) => k);
const DEDUPED_KEYS = new Set(["outboundUrl", "secretRef", "allowedChatIds"]);
const TG_KEYS = new Set(["botTokenRef", "apiBaseUrl"]);
const STATUS_BADGE: Record<C.BotRuntimeStatus, readonly [BadgeVariant, string]> = {
    running: ["emerald", "Running"],
    error: ["rose", "Error"],
    unconfigured: ["amber", "Unconfigured"],
    stopped: ["neutral", "Stopped"],
};

const BOT_APPROVAL_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit default" },
    ...APPROVAL_OPTS,
];
const BOT_EXEC_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit default" },
    ...EXEC_OPTS,
];
const REPLY_OPTS = mkOpts([
    ["fallback", "Fallback (auto reply if no channel tool call)"],
    ["auto", "Always auto-reply"],
    ["explicit_only", "Explicit tool calls only"],
]);
const DELIVERY_OPTS = mkOpts([
    ["followUp", "Follow-up (queue)"],
    ["steer", "Steer active run"],
]);
const CONTEXT_OPTS = mkOpts([
    ["shared", "Shared session context"],
    ["isolated_branch", "Isolated branch per fire"],
]);
const TIMER_UNITS = mkOpts([
    ["s", "seconds"],
    ["m", "minutes"],
    ["h", "hours"],
]);
const TRIGGER_PRESETS: ReadonlyArray<readonly [TriggerPresetId, string]> = [
    ["cron", "Cron Schedule"],
    ["timer", "One-shot Timer"],
    ["callback", "HTTP Callback"],
    ["watcher", "Task / Agent"],
];

const isWh = (k: C.ChannelKind) => k === "webhook" || k === "custom";
const extraFieldsOf = (k: C.ChannelKind, a?: C.BotAdapterDescriptor) =>
    (a?.configFields ?? []).filter(
        (f) => !DEDUPED_KEYS.has(f.key) && !(k === "telegram" && TG_KEYS.has(f.key)),
    );

function basePrefix(): string {
    if (typeof window === "undefined") return "";
    try {
        const base =
            typeof document !== "undefined"
                ? document.querySelector("base")?.getAttribute("href")?.trim()
                : "";
        const href = base ? new URL(base, window.location.href).toString() : window.location.href;
        const u = new URL(href);
        return u.protocol === "http:" || u.protocol === "https:"
            ? resolveBaseUrlFromHref(href)
            : "";
    } catch {
        return "";
    }
}
const whUrl = (id?: string) =>
    `${basePrefix()}/api/webhooks/${id?.trim() ? encodeURIComponent(id.trim()) : "<bot-id>"}`;
const whCurl = (u: string) =>
    `curl -X POST "${u}" -H "Content-Type: application/json" -H "X-Harness-Secret: <secret>" -d '{"chatId":"ops","text":"Check git status"}'`;
const cbUrl = (id: string) => `${basePrefix()}/api/callbacks/${encodeURIComponent(id.trim())}`;
const cbCurl = (u: string, sec: boolean) =>
    `curl -X POST "${u}" -H "Content-Type: application/json"${sec ? ' -H "X-Harness-Secret: <secret>"' : ""} -d '{"event":"ping"}'`;

function fmtTestRes(res: C.JsonValue): { ok: boolean; message: string } {
    if (res == null) return { ok: true, message: t("Test succeeded") };
    if (typeof res === "boolean")
        return { ok: res, message: res ? t("Test passed") : t("Test failed") };
    if (typeof res === "string") return { ok: true, message: res };
    if (typeof res === "object" && !Array.isArray(res)) {
        const ok = typeof res.ok === "boolean" ? res.ok : true;
        const msg =
            [res.message, res.detail, res.status, res.error].find(
                (v): v is string => typeof v === "string" && v.length > 0,
            ) ??
            (typeof res.statusCode === "number"
                ? `HTTP ${res.statusCode}`
                : ok
                  ? t("Test request delivered")
                  : t("Test check failed"));
        return { ok, message: msg };
    }
    return { ok: true, message: JSON.stringify(res) };
}

const WebhookBox = ({ botId, compact = false }: { botId?: string; compact?: boolean }) => {
    const { t } = useI18n();
    const url = whUrl(botId);
    return (
        <EndpointCopyBox
            label={t("Inbound Webhook URL")}
            url={url}
            curl={whCurl(url)}
            preview={!botId}
            compact={compact}
            testId={botId ? `webhook-endpoint-${botId}` : "webhook-endpoint-preview"}
            urlTestId="webhook-inbound-url"
        />
    );
};

function RecentDeliveries({
    botId,
    deliveries,
}: {
    botId: string;
    deliveries: readonly C.BotDeliveryRecord[];
}) {
    const { t } = useI18n();
    const [col, setCol] = useState(false);
    const [all, setAll] = useState(false);
    if (!deliveries.length) return null;
    const rows = all ? deliveries : deliveries.slice(0, 3);
    return (
        <div className="bots-deliveries" data-testid={`bot-deliveries-${botId}`}>
            <button
                type="button"
                className="bots-deliveries-toggle"
                aria-expanded={!col}
                onClick={() => setCol((p) => !p)}
            >
                <span className="bots-deliveries-title-wrap">
                    {col ? <Ic.ChevronRightIcon size={12} /> : <Ic.ChevronDownIcon size={12} />}
                    <span>{t("Recent Deliveries ({count})", { count: deliveries.length })}</span>
                </span>
            </button>
            {!col && (
                <div className="bots-delivery-list">
                    {rows.map((it, i) => (
                        <div
                            key={`${it.timestamp}-${it.direction}-${i}`}
                            className="bots-delivery-row"
                            data-testid="bot-delivery-row"
                        >
                            <span
                                className={`bots-delivery-dot bots-delivery-dot--${it.ok ? "ok" : "fail"}`}
                                aria-label={it.ok ? "Delivery succeeded" : "Delivery failed"}
                            />
                            <span
                                className={`bots-delivery-dir bots-delivery-dir--${it.direction} mono`}
                            >
                                {it.direction === "in" ? "IN" : "OUT"}
                            </span>
                            {it.statusCode !== undefined && (
                                <span
                                    className={`bots-delivery-code mono tabular-nums${it.ok ? "" : " bots-delivery-code--fail"}`}
                                >
                                    {it.statusCode}
                                </span>
                            )}
                            <span className="bots-delivery-summary" title={it.summary}>
                                {it.summary}
                            </span>
                            <span
                                className="bots-delivery-time mono tabular-nums"
                                title={it.timestamp}
                            >
                                {Fmt.formatTimeShort(it.timestamp) ||
                                    Fmt.formatRelativeTime(it.timestamp)}
                            </span>
                        </div>
                    ))}
                    {deliveries.length > 3 && (
                        <button
                            type="button"
                            className="bots-deliveries-more"
                            onClick={() => setAll((p) => !p)}
                        >
                            {all
                                ? t("Show fewer")
                                : t("Show all {count}", { count: deliveries.length })}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

interface BotDraft {
    id?: string;
    name: string;
    kind: C.ChannelKind;
    enabled: boolean;
    defaultProjectId: string;
    defaultDriverInstanceId: string;
    defaultApprovalProfile: "" | C.ApprovalProfile;
    defaultExecutionMode: "" | C.ExecutionMode;
    outboundUrl: string;
    secretRef: string;
    allowedChatIdsText: string;
    eventSubscriptions: readonly C.BotEventSubscription[];
    config: Readonly<Record<string, string>>;
}

function makeBotDraft(
    kind: C.ChannelKind,
    adapters: readonly C.BotAdapterDescriptor[],
    cfg?: C.BotConfigRecord,
): BotDraft {
    const k = cfg?.kind ?? kind;
    const config: Record<string, string> = {};
    if (k === "telegram") {
        config.botTokenRef = cfg?.config?.botTokenRef ?? "";
        config.apiBaseUrl = cfg?.config?.apiBaseUrl ?? "";
    }
    for (const f of extraFieldsOf(
        k,
        adapters.find((a) => a.kind === k),
    ))
        config[f.key] = cfg?.config?.[f.key] ?? "";
    for (const [ck, cv] of Object.entries(cfg?.config ?? {}))
        if (!DEDUPED_KEYS.has(ck)) config[ck] = cv;
    return {
        id: cfg?.id,
        name: cfg?.name ?? "",
        kind: k,
        enabled: cfg?.enabled ?? true,
        defaultProjectId: cfg?.defaultProjectId ?? "",
        defaultDriverInstanceId: cfg?.defaultDriverInstanceId ?? "",
        defaultApprovalProfile: cfg?.defaultApprovalProfile ?? "",
        defaultExecutionMode: cfg?.defaultExecutionMode ?? "",
        outboundUrl: cfg?.outboundUrl ?? cfg?.config?.outboundUrl ?? "",
        secretRef: cfg?.secretRef ?? cfg?.config?.secretRef ?? "",
        allowedChatIdsText: cfg?.allowedChatIds?.join(", ") ?? cfg?.config?.allowedChatIds ?? "",
        eventSubscriptions: cfg ? [...cfg.eventSubscriptions] : [...DEFAULT_SUBS],
        config,
    };
}

const makeTrigDraft = (preset: TriggerPresetId = "cron") => ({
    preset,
    label: "",
    cron: "0 9 * * *",
    afterAmount: "5",
    afterUnit: "m" as "s" | "m" | "h",
    callbackId: "hook-event",
    callbackSecret: "",
    taskId: "",
    deliveryMode: "followUp" as C.InteractMode,
    contextMode: "shared" as C.TriggerContextMode,
    once: preset === "timer",
    prompt: "",
});

function buildMatcher(d: ReturnType<typeof makeTrigDraft>): {
    matcher?: C.EventMatcher;
    callbackId?: string;
    callbackSecret?: string;
    err?: string;
} {
    if (!d.label.trim()) return { err: t("Trigger label is required.") };
    if (d.preset === "cron")
        return d.cron.trim()
            ? { matcher: { kind: "timer", cron: d.cron.trim() } }
            : { err: t("Cron expression is required.") };
    if (d.preset === "timer") {
        const n = Number(d.afterAmount);
        return Number.isFinite(n) && n > 0
            ? {
                  matcher: {
                      kind: "timer",
                      afterMs: Math.round(
                          n *
                              (d.afterUnit === "h"
                                  ? 3_600_000
                                  : d.afterUnit === "m"
                                    ? 60_000
                                    : 1_000),
                      ),
                  },
              }
            : { err: t("Enter a positive delay.") };
    }
    if (d.preset === "callback") {
        const callbackId = d.callbackId.trim();
        return callbackId
            ? {
                  matcher: { kind: "callback", callbackId },
                  callbackId,
                  callbackSecret: d.callbackSecret.trim() || undefined,
              }
            : { err: t("Callback ID is required.") };
    }
    return d.taskId.trim()
        ? { matcher: { kind: "task", taskId: d.taskId.trim(), on: "exit" } }
        : { err: t("Task ID is required.") };
}

function SessionChannelsSection({
    tid,
    bindings,
    bots,
    channelById,
    channelOpts,
    kindLabel,
    onUpsert,
    onDelete,
}: {
    tid: string;
    bindings: readonly C.SessionChannelBinding[];
    bots: readonly C.BotStatusEntry[];
    channelById: ReadonlyMap<string, C.BotStatusEntry>;
    channelOpts: readonly PopoverMenuOption[];
    kindLabel: (k: C.ChannelKind) => string;
    onUpsert?: (input: UpsertChannelBindingInput) => Promise<void>;
    onDelete?: (bindingId: string) => Promise<void>;
}) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [mount, patch, reset] = useDraftState(() => ({
        channelId: bots[0]?.config.id ?? "",
        label: "",
        targetChatId: "",
        allowedChatIdsText: "",
        replyMode: "fallback" as C.ChannelReplyMode,
        inboundEnabled: true,
        outboundEnabled: true,
    }));
    const act = useAsyncAction();

    const save = (e: FormEvent) => {
        e.preventDefault();
        if (!onUpsert) return;
        const chId = mount.channelId || bots[0]?.config.id || "";
        if (!chId) return act.setError(t("Select a channel adapter first."));
        void act.run(async () => {
            const allowed = parseCommaList(mount.allowedChatIdsText);
            await onUpsert({
                threadId: tid,
                channelId: chId,
                label: mount.label.trim() || undefined,
                targetChatId: mount.targetChatId.trim() || undefined,
                allowedChatIds: allowed.length ? allowed : undefined,
                inboundEnabled: mount.inboundEnabled,
                outboundEnabled: mount.outboundEnabled,
                replyMode: mount.replyMode,
            });
            setOpen(false);
            reset({
                channelId: bots[0]?.config.id ?? "",
                label: "",
                targetChatId: "",
                allowedChatIdsText: "",
                replyMode: "fallback",
                inboundEnabled: true,
                outboundEnabled: true,
            });
        });
    };

    return (
        <section className="bots-subsection">
            <div className="bots-subsection-head">
                <h4 className="bots-subsection-title">
                    {t("Mounted Channels ({count})", { count: bindings.length })}
                </h4>
                <Btn
                    testId={`mount-channel-btn-${tid}`}
                    disabled={!bots.length}
                    icon={<Ic.PlusIcon size={12} />}
                    onClick={() => {
                        patch({ channelId: mount.channelId || bots[0]?.config.id || "" });
                        act.clear();
                        setOpen((x) => !x);
                    }}
                >
                    {t("Mount Channel")}
                </Btn>
            </div>
            {open && (
                <form
                    className="bots-inline-form"
                    data-testid={`mount-channel-form-${tid}`}
                    onSubmit={save}
                >
                    {act.error && <div className="form-error">{act.error}</div>}
                    <FieldGrid
                        draft={{ ...mount, channelId: mount.channelId || bots[0]?.config.id || "" }}
                        patch={patch}
                        rowClass="bots-form-grid"
                        rows={[
                            [
                                menuFld("channelId", t("Channel"), `mount-ch-${tid}`, channelOpts),
                                fld(
                                    "label",
                                    t("Binding Label"),
                                    `mount-lbl-${tid}`,
                                    t("e.g. Ops Group"),
                                ),
                                fld(
                                    "targetChatId",
                                    t("Target Chat ID"),
                                    `mount-chat-${tid}`,
                                    "-100123456 or ops",
                                    { dir: "ltr" },
                                ),
                                menuFld(
                                    "replyMode",
                                    t("Reply Mode"),
                                    `mount-reply-${tid}`,
                                    translateOpts(REPLY_OPTS, t),
                                ),
                            ],
                        ]}
                    />
                    <div className="bots-switch-inline-row">
                        <Switch
                            checked={mount.inboundEnabled}
                            onChange={(v) => patch({ inboundEnabled: v })}
                            label={t("Inbound")}
                        />
                        <Switch
                            checked={mount.outboundEnabled}
                            onChange={(v) => patch({ outboundEnabled: v })}
                            label={t("Outbound")}
                        />
                    </div>
                    <div className="bots-form-actions">
                        <Btn variant="ghost" onClick={() => setOpen(false)}>
                            {t("Cancel")}
                        </Btn>
                        <Btn variant="primary" type="submit" disabled={act.busy}>
                            {t("Save Binding")}
                        </Btn>
                    </div>
                </form>
            )}
            {!bindings.length ? (
                <div className="bots-muted-empty">{t("No channels mounted to this session.")}</div>
            ) : (
                <div className="bots-list">
                    {bindings.map((b) => {
                        const ch = channelById.get(b.channelId);
                        const lbl = b.label || ch?.config.name || b.channelId;
                        return (
                            <div
                                key={b.id}
                                className="bots-list-row"
                                data-testid={`binding-row-${b.id}`}
                            >
                                <div className="bots-list-row-main">
                                    <span className="bots-list-row-title">{lbl}</span>
                                    {ch && <Tag>{kindLabel(ch.config.kind)}</Tag>}
                                    {b.targetChatId && (
                                        <code className="mono bots-muted">{b.targetChatId}</code>
                                    )}
                                    <Tag>{b.replyMode}</Tag>
                                </div>
                                <ConfirmButton
                                    iconOnly
                                    ariaLabel={`Remove binding ${lbl}`}
                                    confirmLabel={t("Confirm Remove")}
                                    icon={<Ic.TrashIcon size={12} />}
                                    onConfirm={() => onDelete?.(b.id)}
                                />
                            </div>
                        );
                    })}
                </div>
            )}
        </section>
    );
}

function SessionTriggersSection({
    tid,
    triggers,
    onUpsert,
    onDelete,
    onToggle,
    onFire,
}: {
    tid: string;
    triggers: readonly C.TriggerRecord[];
    onUpsert?: (input: UpsertTriggerInput) => Promise<void>;
    onDelete?: (triggerId: string) => Promise<void>;
    onToggle?: (triggerId: string, enabled: boolean) => Promise<void>;
    onFire?: (triggerId: string) => Promise<void>;
}) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [trig, patch, reset] = useDraftState(() => makeTrigDraft("cron"));
    const act = useAsyncAction();
    const [firingId, setFiringId] = useState<string | undefined>();

    const save = (e: FormEvent) => {
        e.preventDefault();
        if (!onUpsert) return;
        const built = buildMatcher(trig);
        if (built.err || !built.matcher) return act.setError(built.err);
        void act.run(async () => {
            await onUpsert({
                threadId: tid,
                label: trig.label.trim(),
                enabled: true,
                once: trig.once,
                match: "any",
                matchers: [built.matcher!],
                deliveryMode: trig.deliveryMode,
                contextMode: trig.contextMode,
                prompt: trig.prompt.trim() || undefined,
                callbackId: built.callbackId,
                callbackSecret: built.callbackSecret,
            });
            setOpen(false);
            reset(makeTrigDraft("cron"));
        });
    };

    return (
        <section className="bots-subsection">
            <div className="bots-subsection-head">
                <h4 className="bots-subsection-title">
                    {t("Triggers ({count})", { count: triggers.length })}
                </h4>
                <Btn
                    testId={`add-trigger-btn-${tid}`}
                    icon={<Ic.ZapIcon size={12} />}
                    onClick={() => {
                        reset(makeTrigDraft("cron"));
                        act.clear();
                        setOpen((x) => !x);
                    }}
                >
                    {t("Add Trigger")}
                </Btn>
            </div>
            {open && (
                <form
                    className="bots-inline-form"
                    data-testid={`add-trigger-form-${tid}`}
                    onSubmit={save}
                >
                    {act.error && <div className="form-error">{act.error}</div>}
                    <div className="bots-preset-row">
                        {TRIGGER_PRESETS.map(([pid, pl]) => (
                            <button
                                key={pid}
                                type="button"
                                className={`bots-preset-btn${trig.preset === pid ? " bots-preset-btn--active" : ""}`}
                                onClick={() => patch({ preset: pid, once: pid === "timer" })}
                            >
                                {t(pl)}
                            </button>
                        ))}
                    </div>
                    <FieldGrid
                        draft={trig}
                        patch={patch}
                        rowClass="bots-form-grid"
                        rows={[
                            [
                                fld(
                                    "label",
                                    t("Label"),
                                    `trig-label-${tid}`,
                                    "Morning CI Summary",
                                    {
                                        required: true,
                                    },
                                ),
                                trig.preset === "cron" &&
                                    fld(
                                        "cron",
                                        t("Cron Expression"),
                                        `trig-cron-${tid}`,
                                        "0 9 * * *",
                                        { dir: "ltr" },
                                    ),
                                trig.preset === "timer" && {
                                    key: "timer-delay",
                                    render: (
                                        <FieldRow label={t("Delay")} htmlFor={`trig-delay-${tid}`}>
                                            <div className="bots-timer-row">
                                                <Input
                                                    id={`trig-delay-${tid}`}
                                                    size="sm"
                                                    aria-label="Timer delay amount"
                                                    value={trig.afterAmount}
                                                    onChange={(e) =>
                                                        patch({ afterAmount: e.target.value })
                                                    }
                                                />
                                                <PopoverMenu
                                                    ariaLabel="Timer delay unit"
                                                    value={trig.afterUnit}
                                                    options={translateOpts(TIMER_UNITS, t)}
                                                    onChange={(v) =>
                                                        patch({ afterUnit: v as "s" | "m" | "h" })
                                                    }
                                                />
                                            </div>
                                        </FieldRow>
                                    ),
                                },
                                trig.preset === "callback" &&
                                    fld(
                                        "callbackId",
                                        t("Callback ID"),
                                        `trig-cbid-${tid}`,
                                        "gh-release",
                                        { dir: "ltr" },
                                    ),
                                trig.preset === "callback" &&
                                    fld(
                                        "callbackSecret",
                                        t("Callback Secret (optional)"),
                                        `trig-cbsec-${tid}`,
                                        "CALLBACK_SECRET",
                                        { dir: "ltr" },
                                    ),
                                trig.preset === "watcher" &&
                                    fld(
                                        "taskId",
                                        t("Task ID"),
                                        `trig-task-${tid}`,
                                        "build-task-1",
                                        {
                                            dir: "ltr",
                                        },
                                    ),
                                menuFld(
                                    "deliveryMode",
                                    t("Delivery"),
                                    `trig-deliv-${tid}`,
                                    translateOpts(DELIVERY_OPTS, t),
                                ),
                                menuFld(
                                    "contextMode",
                                    t("Context"),
                                    `trig-ctx-${tid}`,
                                    translateOpts(CONTEXT_OPTS, t),
                                ),
                            ],
                            fld(
                                "prompt",
                                t("Prompt (optional)"),
                                `trig-prompt-${tid}`,
                                t("Prompt injected when trigger fires..."),
                                { type: "textarea", rows: 2 },
                            ),
                        ]}
                    />
                    <div className="bots-form-actions">
                        <Switch
                            checked={trig.once}
                            onChange={(once) => patch({ once })}
                            label={t("Fire once")}
                        />
                        <div className="bots-btn-group">
                            <Btn variant="ghost" onClick={() => setOpen(false)}>
                                {t("Cancel")}
                            </Btn>
                            <Btn variant="primary" type="submit" disabled={act.busy}>
                                {t("Create Trigger")}
                            </Btn>
                        </div>
                    </div>
                </form>
            )}
            {!triggers.length ? (
                <div className="bots-muted-empty">
                    {t("No triggers configured on this session.")}
                </div>
            ) : (
                <div className="bots-list">
                    {triggers.map((tr) => {
                        const m = tr.matchers[0];
                        const badge = m
                            ? m.kind === "timer" && m.cron
                                ? "Cron"
                                : m.kind[0]!.toUpperCase() + m.kind.slice(1)
                            : "Event";
                        const detail = m ? formatEventMatcherSummary(m) : "";
                        const cid =
                            tr.callbackId?.trim() ||
                            tr.matchers.find((x) => x.kind === "callback")?.callbackId?.trim();
                        const url = cid ? cbUrl(cid) : "";
                        return (
                            <div
                                key={tr.id}
                                className="bots-trigger-row"
                                data-testid={`trigger-row-${tr.id}`}
                            >
                                <div className="bots-list-row">
                                    <div className="bots-list-row-main">
                                        <Ic.ClockIcon size={12} />
                                        <span className="bots-list-row-title">{tr.label}</span>
                                        <Tag variant="violet">{badge}</Tag>
                                        {detail && (
                                            <code className="mono bots-muted">{detail}</code>
                                        )}
                                        {tr.triggerCount > 0 && (
                                            <span className="bots-muted tabular-nums">
                                                · {tr.triggerCount}×
                                            </span>
                                        )}
                                    </div>
                                    <div className="bots-btn-group">
                                        <Switch
                                            checked={tr.enabled}
                                            ariaLabel={`Toggle trigger ${tr.label}`}
                                            onChange={(en) => void onToggle?.(tr.id, en)}
                                        />
                                        <Btn
                                            testId={`fire-trigger-${tr.id}`}
                                            disabled={firingId === tr.id}
                                            icon={<Ic.PlayIcon size={10} />}
                                            onClick={() => {
                                                if (!onFire) return;
                                                setFiringId(tr.id);
                                                void onFire(tr.id).finally(() =>
                                                    setFiringId(undefined),
                                                );
                                            }}
                                        >
                                            {t("Fire Now")}
                                        </Btn>
                                        <ConfirmButton
                                            iconOnly
                                            ariaLabel={`Delete trigger ${tr.label}`}
                                            confirmLabel={t("Confirm Delete")}
                                            icon={<Ic.TrashIcon size={12} />}
                                            onConfirm={() => onDelete?.(tr.id)}
                                        />
                                    </div>
                                </div>
                                {cid && (
                                    <div
                                        className="bots-callback-strip"
                                        data-testid={`trigger-callback-box-${tr.id}`}
                                    >
                                        <code
                                            className="bots-callback-url mono"
                                            data-testid={`trigger-callback-url-${tr.id}`}
                                        >
                                            {url}
                                        </code>
                                        <div className="bots-callback-actions">
                                            <CopyButton
                                                text={url}
                                                label={t("Copy Callback URL")}
                                                copiedLabel={t("Copied!")}
                                                variant="secondary"
                                                testId={`copy-callback-url-${tr.id}`}
                                            />
                                            <CopyButton
                                                text={cbCurl(url, Boolean(tr.callbackSecret))}
                                                label={t("Copy curl")}
                                                copiedLabel={t("Copied!")}
                                                variant="ghost"
                                                testId={`copy-callback-curl-${tr.id}`}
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
    );
}

function BotSessionCard({
    thread,
    expanded,
    project,
    bindings,
    triggers,
    bots,
    channelById,
    channelOpts,
    kindLabel,
    onToggleExpand,
    p,
}: {
    thread: C.ThreadRecord;
    expanded: boolean;
    project?: C.ProjectRecord;
    bindings: readonly C.SessionChannelBinding[];
    triggers: readonly C.TriggerRecord[];
    bots: readonly C.BotStatusEntry[];
    channelById: ReadonlyMap<string, C.BotStatusEntry>;
    channelOpts: readonly PopoverMenuOption[];
    kindLabel: (k: C.ChannelKind) => string;
    onToggleExpand: () => void;
    p: BotsViewProps;
}) {
    const { t } = useI18n();
    const tid = thread.id;
    const [persona, patchPersona] = useDraftState(() => ({
        name: thread.botPersona?.name ?? thread.title,
        description: thread.botPersona?.description ?? "",
        systemPrompt: thread.botPersona?.systemPrompt ?? "",
        enabled: thread.botPersona?.enabled ?? true,
    }));
    const personaAct = useAsyncAction();

    const savePersona = () => {
        if (!p.onUpdateThreadBot) return;
        void personaAct.run(
            async () => {
                await p.onUpdateThreadBot!(tid, {
                    title: persona.name.trim() || thread.title,
                    isBot: true,
                    botPersona: {
                        name: persona.name.trim() || thread.title,
                        description: persona.description.trim() || undefined,
                        systemPrompt: persona.systemPrompt.trim() || undefined,
                        enabled: persona.enabled,
                    },
                });
                window.setTimeout(() => personaAct.setHint(undefined), 1800);
            },
            { successHint: t("Persona saved") },
        );
    };

    return (
        <article
            className={`bots-card bots-session-card${expanded ? " bots-session-card--expanded" : ""}`}
            data-testid={`bot-session-card-${tid}`}
        >
            <div className="bots-session-head">
                <button
                    type="button"
                    className="bots-session-toggle"
                    aria-expanded={expanded}
                    data-testid={`bot-session-toggle-${tid}`}
                    onClick={onToggleExpand}
                >
                    {expanded ? (
                        <Ic.ChevronDownIcon size={14} />
                    ) : (
                        <Ic.ChevronRightIcon size={14} />
                    )}
                    <span className={Fmt.getRunStateDotClass(thread.runState)} />
                    <div className="bots-session-summary">
                        <div className="bots-session-title-row">
                            <span className="bots-session-name">
                                {thread.botPersona?.name ?? thread.title}
                            </span>
                            {project && (
                                <Tag>
                                    <Ic.FolderIcon size={10} /> {project.name}
                                </Tag>
                            )}
                            {bindings.map((b) => (
                                <Tag key={b.id} variant="blue">
                                    {channelById.get(b.channelId)
                                        ? kindLabel(channelById.get(b.channelId)!.config.kind)
                                        : "Channel"}
                                </Tag>
                            ))}
                            {triggers.length > 0 && (
                                <Tag variant="violet">
                                    {t(
                                        triggers.length === 1
                                            ? "{count} trigger"
                                            : "{count} triggers",
                                        {
                                            count: triggers.length,
                                        },
                                    )}
                                </Tag>
                            )}
                        </div>
                        {thread.botPersona?.description && (
                            <div className="bots-session-desc">{thread.botPersona.description}</div>
                        )}
                    </div>
                </button>
                <div className="bots-session-head-actions">
                    <Btn
                        testId={`open-bot-chat-${tid}`}
                        icon={<Ic.MessageSquareIcon size={12} />}
                        onClick={() => p.onSelectThread(tid)}
                    >
                        {t("Open Chat")}
                    </Btn>
                </div>
            </div>
            {expanded && (
                <div className="bots-session-detail" data-testid={`bot-session-detail-${tid}`}>
                    <section className="bots-subsection">
                        <div className="bots-subsection-head">
                            <h4 className="bots-subsection-title">{t("Persona & Instructions")}</h4>
                            <Switch
                                checked={persona.enabled}
                                ariaLabel={`Toggle bot persona ${persona.name}`}
                                onChange={(enabled) => patchPersona({ enabled })}
                            />
                        </div>
                        <FieldGrid
                            draft={persona}
                            patch={patchPersona}
                            rowClass="bots-form-grid"
                            rows={[
                                [
                                    fld("name", t("Name"), `persona-name-${tid}`),
                                    fld("description", t("Description"), `persona-desc-${tid}`),
                                ],
                                fld(
                                    "systemPrompt",
                                    t("System Prompt"),
                                    `persona-prompt-${tid}`,
                                    undefined,
                                    { type: "textarea" },
                                ),
                            ]}
                        />
                        <div className="bots-form-actions">
                            {personaAct.hint ? (
                                <Tag variant="emerald">{personaAct.hint}</Tag>
                            ) : (
                                <span />
                            )}
                            <Btn
                                variant="primary"
                                disabled={personaAct.busy || !p.onUpdateThreadBot}
                                onClick={savePersona}
                            >
                                {t("Save Persona")}
                            </Btn>
                        </div>
                    </section>
                    <SessionChannelsSection
                        tid={tid}
                        bindings={bindings}
                        bots={bots}
                        channelById={channelById}
                        channelOpts={channelOpts}
                        kindLabel={kindLabel}
                        onUpsert={p.onUpsertChannelBinding}
                        onDelete={p.onDeleteChannelBinding}
                    />
                    <SessionTriggersSection
                        tid={tid}
                        triggers={triggers}
                        onUpsert={p.onUpsertTrigger}
                        onDelete={p.onDeleteTrigger}
                        onToggle={p.onSetTriggerEnabled}
                        onFire={p.onFireTrigger}
                    />
                </div>
            )}
        </article>
    );
}

function ChannelEditorForm({
    draft,
    patch,
    reset,
    botAdapters,
    adapterOpts,
    projectOpts,
    driverOpts,
    saving,
    err,
    onClose,
    onSubmit,
}: {
    draft: BotDraft;
    patch: (p: Partial<BotDraft>) => void;
    reset: (n: BotDraft) => void;
    botAdapters: readonly C.BotAdapterDescriptor[];
    adapterOpts: readonly PopoverMenuOption[];
    projectOpts: readonly PopoverMenuOption[];
    driverOpts: readonly PopoverMenuOption[];
    saving: boolean;
    err?: string;
    onClose: () => void;
    onSubmit: (e: FormEvent) => void;
}) {
    const { t } = useI18n();
    const extra = extraFieldsOf(
        draft.kind,
        botAdapters.find((a) => a.kind === draft.kind),
    );
    const patchCfg = (k: string, v: string) => patch({ config: { ...draft.config, [k]: v } });
    return (
        <form className="bots-card bots-editor" data-testid="bots-editor-panel" onSubmit={onSubmit}>
            <div className="bots-card-head">
                <h3 className="bots-section-title">
                    {draft.id ? t("Edit Channel") : t("New Channel")}
                </h3>
                <IconBtn label={t("Close")} onClick={onClose}>
                    <Ic.XIcon size={14} />
                </IconBtn>
            </div>
            {err && (
                <div className="form-error" role="alert">
                    {err}
                </div>
            )}
            <FieldGrid
                draft={draft}
                patch={patch}
                rowClass="bots-form-grid"
                rows={[
                    [
                        fld("name", t("Name"), "bot-name", "Deploy Notifications Webhook", {
                            required: true,
                        }),
                        menuFld("kind", t("Adapter"), "bot-kind", adapterOpts, {
                            disabled: Boolean(draft.id),
                            onValue: (v) => reset(makeBotDraft(v as C.ChannelKind, botAdapters)),
                        }),
                        menuFld("defaultProjectId", t("Default Project"), "bot-proj", projectOpts),
                        menuFld(
                            "defaultDriverInstanceId",
                            t("Default Driver"),
                            "bot-drv",
                            driverOpts,
                        ),
                        menuFld(
                            "defaultApprovalProfile",
                            t("Permission Profile"),
                            "bot-approval",
                            translateOpts(BOT_APPROVAL_OPTS, t),
                        ),
                        menuFld(
                            "defaultExecutionMode",
                            t("Execution Mode"),
                            "bot-exec",
                            translateOpts(BOT_EXEC_OPTS, t),
                        ),
                    ],
                ]}
            />
            {isWh(draft.kind) && (
                <div className="bots-form-section">
                    <FieldGrid
                        draft={draft}
                        patch={patch}
                        rowClass="bots-form-grid"
                        rows={[
                            [
                                fld(
                                    "outboundUrl",
                                    t("Outbound Webhook URL"),
                                    "bot-outbound",
                                    "https://hooks.example.com/harness",
                                    { dir: "ltr" },
                                ),
                                fld(
                                    "secretRef",
                                    t("Shared Secret (env var or value)"),
                                    "bot-secret",
                                    "HARNESS_WEBHOOK_SECRET",
                                    { dir: "ltr" },
                                ),
                            ],
                        ]}
                    />
                    <WebhookBox botId={draft.id} compact />
                </div>
            )}
            {draft.kind === "telegram" && (
                <div className="bots-form-section" data-testid="telegram-settings-section">
                    <h4 className="bots-subsection-title">{t("Telegram Settings")}</h4>
                    <div className="bots-form-grid">
                        <FieldRow label={t("Bot Token (env var or value)")} htmlFor="tg-token">
                            <Input
                                id="tg-token"
                                size="sm"
                                dir="ltr"
                                placeholder="TELEGRAM_BOT_TOKEN"
                                value={draft.config.botTokenRef ?? ""}
                                onChange={(e) => patchCfg("botTokenRef", e.target.value)}
                            />
                        </FieldRow>
                        <FieldRow label={t("API Base URL (optional)")} htmlFor="tg-api">
                            <Input
                                id="tg-api"
                                size="sm"
                                dir="ltr"
                                placeholder="https://api.telegram.org"
                                value={draft.config.apiBaseUrl ?? ""}
                                onChange={(e) => patchCfg("apiBaseUrl", e.target.value)}
                            />
                        </FieldRow>
                    </div>
                    <div className="bots-hint">
                        {t("Tip: Get your numeric chat ID from @userinfobot or @RawDataBot.")}
                    </div>
                </div>
            )}
            {extra.length > 0 && (
                <div className="bots-form-grid">
                    {extra.map((f) => (
                        <FieldRow key={f.key} label={f.label} htmlFor={`bot-cfg-${f.key}`}>
                            <Input
                                id={`bot-cfg-${f.key}`}
                                size="sm"
                                dir="ltr"
                                type={f.secret ? "password" : "text"}
                                placeholder={f.placeholder}
                                value={draft.config[f.key] ?? ""}
                                onChange={(e) => patchCfg(f.key, e.target.value)}
                            />
                        </FieldRow>
                    ))}
                </div>
            )}
            <FieldRow label={t("Allowed Chat IDs (comma separated)")} htmlFor="bot-chats">
                <Input
                    id="bot-chats"
                    size="sm"
                    dir="ltr"
                    placeholder="123456789, -100987654321"
                    value={draft.allowedChatIdsText}
                    onChange={(e) => patch({ allowedChatIdsText: e.target.value })}
                />
            </FieldRow>
            <div className="bots-subs-grid">
                {EVENT_SUBS.map(([id, label, desc]) => {
                    const checked = draft.eventSubscriptions.includes(id);
                    return (
                        <label key={id} className="bots-sub-check">
                            <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                    patch({
                                        eventSubscriptions: checked
                                            ? draft.eventSubscriptions.filter((x) => x !== id)
                                            : [...draft.eventSubscriptions, id],
                                    })
                                }
                            />
                            <span>
                                <strong>{t(label)}</strong>
                                <small>{t(desc)}</small>
                            </span>
                        </label>
                    );
                })}
            </div>
            <div className="bots-form-actions">
                <Switch
                    checked={draft.enabled}
                    onChange={(enabled) => patch({ enabled })}
                    label={t("Enable channel")}
                />
                <div className="bots-btn-group">
                    <Btn variant="ghost" size="sm" onClick={onClose}>
                        {t("Cancel")}
                    </Btn>
                    <Btn variant="primary" size="sm" type="submit" disabled={saving}>
                        {saving
                            ? t("Saving...")
                            : draft.id
                              ? t("Save Channel")
                              : t("Create Channel")}
                    </Btn>
                </div>
            </div>
        </form>
    );
}

function ChannelCard({
    entry,
    project,
    kindLabel,
    testing,
    testResult,
    onToggleEnabled,
    onTest,
    onEdit,
    onDelete,
}: {
    entry: C.BotStatusEntry;
    project?: C.ProjectRecord;
    kindLabel: (k: C.ChannelKind) => string;
    testing: boolean;
    testResult?: { ok: boolean; message: string };
    onToggleEnabled: (enabled: boolean) => void;
    onTest: () => void;
    onEdit: () => void;
    onDelete: () => Promise<void>;
}) {
    const { t } = useI18n();
    const { config: c } = entry;
    const [bv, bl] = STATUS_BADGE[entry.status];
    return (
        <article className="bots-card" data-testid={`bot-card-${c.id}`}>
            <div className="bots-card-head">
                <div className="bots-card-title-group">
                    <span className="bots-card-name">{c.name}</span>
                    <Tag>{kindLabel(c.kind)}</Tag>
                    <Tag variant={bv}>{t(bl)}</Tag>
                </div>
                <Switch
                    checked={c.enabled}
                    ariaLabel={`Toggle channel ${c.name}`}
                    onChange={onToggleEnabled}
                />
            </div>
            <div className="bots-card-meta">
                {project && (
                    <span>
                        <Ic.FolderIcon size={11} /> {project.name}
                    </span>
                )}
                {c.defaultApprovalProfile && (
                    <span>
                        <Ic.ShieldIcon size={11} />{" "}
                        {Fmt.formatApprovalProfileLabel(c.defaultApprovalProfile)}
                    </span>
                )}
                {c.defaultExecutionMode && (
                    <span>{Fmt.formatExecutionModeLabel(c.defaultExecutionMode, "long")}</span>
                )}
                {(entry.messagesIn !== undefined || entry.messagesOut !== undefined) && (
                    <span className="mono tabular-nums">
                        ↓{entry.messagesIn ?? 0} ↑{entry.messagesOut ?? 0}
                    </span>
                )}
                {entry.lastError && <span className="bots-err-inline">{entry.lastError}</span>}
            </div>
            {isWh(c.kind) && <WebhookBox botId={c.id} compact />}
            {entry.recentDeliveries && (
                <RecentDeliveries botId={c.id} deliveries={entry.recentDeliveries} />
            )}
            {testResult && (
                <div
                    className={`bots-test-result bots-test-result--${testResult.ok ? "ok" : "fail"}`}
                >
                    {testResult.message}
                </div>
            )}
            <div className="bots-card-footer">
                <Btn
                    disabled={testing}
                    icon={
                        <Ic.RefreshIcon
                            size={11}
                            className={testing ? "settings-spin" : undefined}
                        />
                    }
                    onClick={onTest}
                >
                    {t("Test")}
                </Btn>
                <Btn variant="ghost" icon={<Ic.PencilIcon size={11} />} onClick={onEdit}>
                    {t("Edit")}
                </Btn>
                <ConfirmButton
                    label={t("Delete")}
                    confirmLabel={t("Confirm Delete")}
                    variant="ghost"
                    icon={<Ic.TrashIcon size={11} />}
                    onConfirm={onDelete}
                />
            </div>
        </article>
    );
}

export function BotsView(props: BotsViewProps) {
    const { t } = useI18n();
    const {
        bots,
        botAdapters,
        projects,
        drivers,
        botThreads,
        allThreads,
        triggers = [],
        channelBindings = [],
        initialTab = "sessions",
        initialSelectedSessionId,
        onCreateBotSession,
        onUpsertBot,
        onDeleteBot,
        onSetBotEnabled,
        onTestBot,
        onOpenMobileSidebar,
        onBackToThreads,
    } = props;

    const [activeTab, setActiveTab] = useState<"sessions" | "channels">(initialTab);
    const [expId, setExpId] = useState<string | undefined>(initialSelectedSessionId);
    useEffect(() => setActiveTab(initialTab), [initialTab]);
    useEffect(() => {
        if (initialSelectedSessionId) {
            setExpId(initialSelectedSessionId);
            setActiveTab("sessions");
        }
    }, [initialSelectedSessionId]);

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
        const m = new Map(botThreads.map((t) => [t.id, t]));
        if (expId && !m.has(expId)) {
            const hit = allThreads?.find((t) => t.id === expId);
            if (hit) m.set(hit.id, hit);
        }
        return [...m.values()];
    }, [botThreads, allThreads, expId]);
    const bindsByT = useMemo(() => {
        const m = new Map<string, C.SessionChannelBinding[]>();
        for (const b of channelBindings) m.set(b.threadId, [...(m.get(b.threadId) ?? []), b]);
        return m;
    }, [channelBindings]);
    const trigsByT = useMemo(() => {
        const m = new Map<string, C.TriggerRecord[]>();
        for (const t of triggers) m.set(t.threadId, [...(m.get(t.threadId) ?? []), t]);
        return m;
    }, [triggers]);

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
        if (!onCreateBotSession) return;
        const pid = sDraft.projectId || projects[0]?.id || "";
        if (!sDraft.name.trim() || !pid)
            return sessAct.setError(t("Session name and project are required."));
        void sessAct.run(async () => {
            const id = await onCreateBotSession({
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
            const cleanCfg: Record<string, string> = {};
            for (const [k, v] of Object.entries(bDraft.config))
                if (v.trim()) cleanCfg[k] = v.trim();
            const allowed = parseCommaList(bDraft.allowedChatIdsText);
            await onUpsertBot({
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
        setTestId(id);
        void onTestBot(id)
            .then((r) => setTestRes((x) => ({ ...x, [id]: fmtTestRes(r) })))
            .catch((e: unknown) =>
                setTestRes((x) => ({
                    ...x,
                    [id]: { ok: false, message: e instanceof Error ? e.message : String(e) },
                })),
            )
            .finally(() => setTestId(undefined));
    };

    return (
        <div className="bots-view" data-testid="bots-view">
            <header className="bots-header">
                <div className="bots-header-left">
                    {onOpenMobileSidebar && (
                        <IconBtn
                            label={t("Open navigation sidebar")}
                            className="mobile-only"
                            onClick={onOpenMobileSidebar}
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
                    {onBackToThreads && (
                        <Btn variant="ghost" size="sm" onClick={onBackToThreads}>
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
                                    rows={[
                                        [
                                            fld(
                                                "name",
                                                t("Bot Name"),
                                                "new-bot-name",
                                                t("Release Monitor Bot"),
                                                { required: true },
                                            ),
                                            menuFld(
                                                "projectId",
                                                t("Project"),
                                                "new-bot-proj",
                                                sProjOpts,
                                            ),
                                            fld(
                                                "description",
                                                t("Description"),
                                                "new-bot-desc",
                                                t("Watches CI runs and alerts team"),
                                            ),
                                            menuFld(
                                                "driverInstanceId",
                                                t("Driver"),
                                                "new-bot-driver",
                                                drvOpts,
                                            ),
                                            menuFld(
                                                "approvalProfile",
                                                t("Permission Profile"),
                                                "new-bot-approval",
                                                translateOpts(BOT_APPROVAL_OPTS, t),
                                            ),
                                            menuFld(
                                                "executionMode",
                                                t("Execution Mode"),
                                                "new-bot-exec",
                                                translateOpts(BOT_EXEC_OPTS, t),
                                            ),
                                        ],
                                        fld(
                                            "systemPrompt",
                                            t("System Prompt / Persona Instructions"),
                                            "new-bot-prompt",
                                            t(
                                                "You are an autonomous assistant monitoring repository health...",
                                            ),
                                            { type: "textarea" },
                                        ),
                                    ]}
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
                                {sessions.map((t) => (
                                    <BotSessionCard
                                        key={t.id}
                                        thread={t}
                                        expanded={expId === t.id}
                                        project={projectById.get(t.projectId)}
                                        bindings={bindsByT.get(t.id) ?? []}
                                        triggers={trigsByT.get(t.id) ?? []}
                                        bots={bots}
                                        channelById={channelById}
                                        channelOpts={chOpts}
                                        kindLabel={kindLabel}
                                        onToggleExpand={() =>
                                            setExpId(expId === t.id ? undefined : t.id)
                                        }
                                        p={props}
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
                                                void onSetBotEnabled(entry.config.id, en)
                                            }
                                            onTest={() => runTestBot(entry.config.id)}
                                            onEdit={() =>
                                                openEditor(entry.config.kind, entry.config)
                                            }
                                            onDelete={() => onDeleteBot(entry.config.id)}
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
