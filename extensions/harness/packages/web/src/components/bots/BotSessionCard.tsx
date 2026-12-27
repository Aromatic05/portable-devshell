import { formatEventMatcherSummary } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useState, type FormEvent, type ReactNode } from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    Btn,
    ConfirmButton,
    CopyButton,
    FieldGrid,
    FieldRow,
    fld,
    menuFld,
    parseCommaList,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
} from "../ui/Primitives.js";
import { Switch } from "../ui/Switch.js";
import {
    buildMatcher,
    cbCurl,
    cbUrl,
    CONTEXT_OPTS,
    DELIVERY_OPTS,
    makeTrigDraft,
    REPLY_OPTS,
    TIMER_UNITS,
    TRIGGER_PRESETS,
    type BotsViewProps,
} from "./BotTypes.js";

export interface BotCardCtx {
    bots: readonly C.BotStatusEntry[];
    channelById: ReadonlyMap<string, C.BotStatusEntry>;
    channelOpts: readonly PopoverMenuOption[];
    kindLabel: (k: C.ChannelKind) => string;
    p: BotsViewProps;
}

const SubSection = (a: { title: string; action?: ReactNode; children: ReactNode }) => (
    <section className="bots-subsection">
        <div className="bots-subsection-head">
            <h4 className="bots-subsection-title">{a.title}</h4>
            {a.action}
        </div>
        {a.children}
    </section>
);

function SessionChannelsSection({
    tid,
    bindings,
    ctx,
}: {
    tid: string;
    bindings: readonly C.SessionChannelBinding[];
    ctx: BotCardCtx;
}) {
    const { t } = useI18n();
    const { bots, channelById, channelOpts, kindLabel, p } = ctx;
    const [open, setOpen] = useState(false);
    const initMount = () => ({
        channelId: bots[0]?.config.id ?? "",
        label: "",
        targetChatId: "",
        allowedChatIdsText: "",
        replyMode: "fallback" as C.ChannelReplyMode,
        inboundEnabled: true,
        outboundEnabled: true,
    });
    const [mount, patch, reset] = useDraftState(initMount);
    const act = useAsyncAction();

    const save = (e: FormEvent) => {
        e.preventDefault();
        if (!p.client) return;
        const chId = mount.channelId || bots[0]?.config.id || "";
        if (!chId) return act.setError(t("Select a channel adapter first."));
        void act.run(async () => {
            const allowed = parseCommaList(mount.allowedChatIdsText);
            await p.client!.upsertChannelBinding({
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
            reset(initMount());
        });
    };

    const mountRows = [
        [
            menuFld<typeof mount>("channelId", t("Channel"), `mount-ch-${tid}`, channelOpts),
            fld<typeof mount>("label", t("Binding Label"), `mount-lbl-${tid}`, t("e.g. Ops Group")),
            fld<typeof mount>(
                "targetChatId",
                t("Target Chat ID"),
                `mount-chat-${tid}`,
                "-100123456 or ops",
                { dir: "ltr" },
            ),
            menuFld<typeof mount>(
                "replyMode",
                t("Reply Mode"),
                `mount-reply-${tid}`,
                translateOpts(REPLY_OPTS, t),
            ),
        ],
    ];

    return (
        <SubSection
            title={t("Mounted Channels ({count})", { count: bindings.length })}
            action={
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
            }
        >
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
                        rows={mountRows}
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
                                    onConfirm={() =>
                                        p.client && p.onSafe?.(p.client.deleteChannelBinding(b.id))
                                    }
                                />
                            </div>
                        );
                    })}
                </div>
            )}
        </SubSection>
    );
}

function SessionTriggersSection({
    tid,
    triggers,
    p,
}: {
    tid: string;
    triggers: readonly C.TriggerRecord[];
    p: BotsViewProps;
}) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [trig, patch, reset] = useDraftState(() => makeTrigDraft("cron"));
    const act = useAsyncAction();
    const [firingId, setFiringId] = useState<string | undefined>();

    const save = (e: FormEvent) => {
        e.preventDefault();
        if (!p.client) return;
        const built = buildMatcher(trig);
        if (built.err || !built.matcher) return act.setError(built.err);
        void act.run(async () => {
            await p.client!.upsertTrigger({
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

    const trigRows = [
        [
            fld<typeof trig>("label", t("Label"), `trig-label-${tid}`, "Morning CI Summary", {
                required: true,
            }),
            trig.preset === "cron" &&
                fld<typeof trig>("cron", t("Cron Expression"), `trig-cron-${tid}`, "0 9 * * *", {
                    dir: "ltr",
                }),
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
                                onChange={(e) => patch({ afterAmount: e.target.value })}
                            />
                            <PopoverMenu
                                ariaLabel="Timer delay unit"
                                value={trig.afterUnit}
                                options={translateOpts(TIMER_UNITS, t)}
                                onChange={(v) => patch({ afterUnit: v as "s" | "m" | "h" })}
                            />
                        </div>
                    </FieldRow>
                ),
            },
            trig.preset === "callback" &&
                fld<typeof trig>("callbackId", t("Callback ID"), `trig-cbid-${tid}`, "gh-release", {
                    dir: "ltr",
                }),
            trig.preset === "callback" &&
                fld<typeof trig>(
                    "callbackSecret",
                    t("Callback Secret (optional)"),
                    `trig-cbsec-${tid}`,
                    "CALLBACK_SECRET",
                    { dir: "ltr" },
                ),
            trig.preset === "watcher" &&
                fld<typeof trig>("taskId", t("Task ID"), `trig-task-${tid}`, "build-task-1", {
                    dir: "ltr",
                }),
            menuFld<typeof trig>(
                "deliveryMode",
                t("Delivery"),
                `trig-deliv-${tid}`,
                translateOpts(DELIVERY_OPTS, t),
            ),
            menuFld<typeof trig>(
                "contextMode",
                t("Context"),
                `trig-ctx-${tid}`,
                translateOpts(CONTEXT_OPTS, t),
            ),
        ],
        fld<typeof trig>(
            "prompt",
            t("Prompt (optional)"),
            `trig-prompt-${tid}`,
            t("Prompt injected when trigger fires..."),
            { type: "textarea", rows: 2 },
        ),
    ];

    return (
        <SubSection
            title={t("Triggers ({count})", { count: triggers.length })}
            action={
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
            }
        >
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
                        rows={trigRows}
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
                                            onChange={(en) =>
                                                p.client &&
                                                void p.onSafe?.(
                                                    p.client.setTriggerEnabled(tr.id, en),
                                                )
                                            }
                                        />
                                        <Btn
                                            testId={`fire-trigger-${tr.id}`}
                                            disabled={firingId === tr.id}
                                            icon={<Ic.PlayIcon size={10} />}
                                            onClick={() => {
                                                if (!p.client) return;
                                                setFiringId(tr.id);
                                                void (
                                                    p.onSafe?.(p.client.fireTrigger(tr.id)) ??
                                                    p.client.fireTrigger(tr.id)
                                                ).finally(() => setFiringId(undefined));
                                            }}
                                        >
                                            {t("Fire Now")}
                                        </Btn>
                                        <ConfirmButton
                                            iconOnly
                                            ariaLabel={`Delete trigger ${tr.label}`}
                                            confirmLabel={t("Confirm Delete")}
                                            icon={<Ic.TrashIcon size={12} />}
                                            onConfirm={() =>
                                                p.client &&
                                                p.onSafe?.(p.client.deleteTrigger(tr.id))
                                            }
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
        </SubSection>
    );
}

export function BotSessionCard({
    thread,
    expanded,
    project,
    bindings,
    triggers,
    onToggleExpand,
    ctx,
}: {
    thread: C.ThreadRecord;
    expanded: boolean;
    project?: C.ProjectRecord;
    bindings: readonly C.SessionChannelBinding[];
    triggers: readonly C.TriggerRecord[];
    onToggleExpand: () => void;
    ctx: BotCardCtx;
}) {
    const { t } = useI18n();
    const { channelById, kindLabel, p } = ctx;
    const tid = thread.id;
    const [persona, patchPersona] = useDraftState(() => ({
        name: thread.botPersona?.name ?? thread.title,
        description: thread.botPersona?.description ?? "",
        systemPrompt: thread.botPersona?.systemPrompt ?? "",
        enabled: thread.botPersona?.enabled ?? true,
    }));
    const personaAct = useAsyncAction();

    const savePersona = () => {
        if (!p.client) return;
        void personaAct.run(
            async () => {
                await p.client!.updateThread({
                    threadId: tid,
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

    const personaRows = [
        [
            fld<typeof persona>("name", t("Name"), `persona-name-${tid}`),
            fld<typeof persona>("description", t("Description"), `persona-desc-${tid}`),
        ],
        fld<typeof persona>(
            "systemPrompt",
            t("System Prompt"),
            `persona-prompt-${tid}`,
            undefined,
            { type: "textarea" },
        ),
    ];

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
                                        { count: triggers.length },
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
                    <SubSection
                        title={t("Persona & Instructions")}
                        action={
                            <Switch
                                checked={persona.enabled}
                                ariaLabel={`Toggle bot persona ${persona.name}`}
                                onChange={(enabled) => patchPersona({ enabled })}
                            />
                        }
                    >
                        <FieldGrid
                            draft={persona}
                            patch={patchPersona}
                            rowClass="bots-form-grid"
                            rows={personaRows}
                        />
                        <div className="bots-form-actions">
                            {personaAct.hint ? (
                                <Tag variant="emerald">{personaAct.hint}</Tag>
                            ) : (
                                <span />
                            )}
                            <Btn
                                variant="primary"
                                disabled={personaAct.busy || !p.client}
                                onClick={savePersona}
                            >
                                {t("Save Persona")}
                            </Btn>
                        </div>
                    </SubSection>
                    <SessionChannelsSection tid={tid} bindings={bindings} ctx={ctx} />
                    <SessionTriggersSection tid={tid} triggers={triggers} p={p} />
                </div>
            )}
        </article>
    );
}
