import type * as C from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    Btn,
    ConfirmButton,
    EndpointCopyBox,
    FieldGrid,
    FieldRow,
    fld,
    IconBtn,
    menuFld,
    Tag,
    translateOpts,
} from "../ui/Primitives.js";
import { Switch } from "../ui/Switch.js";
import {
    BOT_APPROVAL_OPTS,
    BOT_EXEC_OPTS,
    EVENT_SUBS,
    extraFieldsOf,
    isWh,
    makeBotDraft,
    STATUS_BADGE,
    whCurl,
    whUrl,
    type BotDraft,
} from "./BotTypes.js";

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

const TG_FIELDS = [
    ["tg-token", "botTokenRef", "Bot Token (env var or value)", "TELEGRAM_BOT_TOKEN"],
    ["tg-api", "apiBaseUrl", "API Base URL (optional)", "https://api.telegram.org"],
] as const;

export function ChannelEditorForm(p: {
    draft: BotDraft;
    patch: (u: Partial<BotDraft>) => void;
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
    const { draft, patch, reset, botAdapters } = p;
    const extra = extraFieldsOf(
        draft.kind,
        botAdapters.find((a) => a.kind === draft.kind),
    );
    const patchCfg = (k: string, v: string) => patch({ config: { ...draft.config, [k]: v } });
    const baseRows = [
        [
            fld<BotDraft>("name", t("Name"), "bot-name", "Deploy Notifications Webhook", {
                required: true,
            }),
            menuFld<BotDraft>("kind", t("Adapter"), "bot-kind", p.adapterOpts, {
                disabled: Boolean(draft.id),
                onValue: (v) => reset(makeBotDraft(v as C.ChannelKind, botAdapters)),
            }),
            menuFld<BotDraft>("defaultProjectId", t("Default Project"), "bot-proj", p.projectOpts),
            menuFld<BotDraft>(
                "defaultDriverInstanceId",
                t("Default Driver"),
                "bot-drv",
                p.driverOpts,
            ),
            menuFld<BotDraft>(
                "defaultApprovalProfile",
                t("Permission Profile"),
                "bot-approval",
                translateOpts(BOT_APPROVAL_OPTS, t),
            ),
            menuFld<BotDraft>(
                "defaultExecutionMode",
                t("Execution Mode"),
                "bot-exec",
                translateOpts(BOT_EXEC_OPTS, t),
            ),
        ],
    ];
    const whRows = [
        [
            fld<BotDraft>(
                "outboundUrl",
                t("Outbound Webhook URL"),
                "bot-outbound",
                "https://hooks.example.com/harness",
                { dir: "ltr" },
            ),
            fld<BotDraft>(
                "secretRef",
                t("Shared Secret (env var or value)"),
                "bot-secret",
                "HARNESS_WEBHOOK_SECRET",
                { dir: "ltr" },
            ),
        ],
    ];
    const chatRows = [
        fld<BotDraft>(
            "allowedChatIdsText",
            t("Allowed Chat IDs (comma separated)"),
            "bot-chats",
            "123456789, -100987654321",
            { dir: "ltr" },
        ),
    ];

    return (
        <form
            className="bots-card bots-editor"
            data-testid="bots-editor-panel"
            onSubmit={p.onSubmit}
        >
            <div className="bots-card-head">
                <h3 className="bots-section-title">
                    {draft.id ? t("Edit Channel") : t("New Channel")}
                </h3>
                <IconBtn label={t("Close")} onClick={p.onClose}>
                    <Ic.XIcon size={14} />
                </IconBtn>
            </div>
            {p.err && (
                <div className="form-error" role="alert">
                    {p.err}
                </div>
            )}
            <FieldGrid draft={draft} patch={patch} rowClass="bots-form-grid" rows={baseRows} />
            {isWh(draft.kind) && (
                <div className="bots-form-section">
                    <FieldGrid
                        draft={draft}
                        patch={patch}
                        rowClass="bots-form-grid"
                        rows={whRows}
                    />
                    <WebhookBox botId={draft.id} compact />
                </div>
            )}
            {draft.kind === "telegram" && (
                <div className="bots-form-section" data-testid="telegram-settings-section">
                    <h4 className="bots-subsection-title">{t("Telegram Settings")}</h4>
                    <div className="bots-form-grid">
                        {TG_FIELDS.map(([id, key, label, placeholder]) => (
                            <FieldRow key={key} label={t(label)} htmlFor={id}>
                                <Input
                                    id={id}
                                    size="sm"
                                    dir="ltr"
                                    placeholder={placeholder}
                                    value={draft.config[key] ?? ""}
                                    onChange={(e) => patchCfg(key, e.target.value)}
                                />
                            </FieldRow>
                        ))}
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
            <FieldGrid draft={draft} patch={patch} rows={chatRows} />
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
                    <Btn variant="ghost" size="sm" onClick={p.onClose}>
                        {t("Cancel")}
                    </Btn>
                    <Btn variant="primary" size="sm" type="submit" disabled={p.saving}>
                        {p.saving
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

export function ChannelCard(p: {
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
    const { entry, project } = p;
    const { config: c } = entry;
    const [bv, bl] = STATUS_BADGE[entry.status];
    return (
        <article className="bots-card" data-testid={`bot-card-${c.id}`}>
            <div className="bots-card-head">
                <div className="bots-card-title-group">
                    <span className="bots-card-name">{c.name}</span>
                    <Tag>{p.kindLabel(c.kind)}</Tag>
                    <Tag variant={bv}>{t(bl)}</Tag>
                </div>
                <Switch
                    checked={c.enabled}
                    ariaLabel={`Toggle channel ${c.name}`}
                    onChange={p.onToggleEnabled}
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
            {p.testResult && (
                <div
                    className={`bots-test-result bots-test-result--${p.testResult.ok ? "ok" : "fail"}`}
                >
                    {p.testResult.message}
                </div>
            )}
            <div className="bots-card-footer">
                <Btn
                    disabled={p.testing}
                    icon={
                        <Ic.RefreshIcon
                            size={11}
                            className={p.testing ? "settings-spin" : undefined}
                        />
                    }
                    onClick={p.onTest}
                >
                    {t("Test")}
                </Btn>
                <Btn variant="ghost" icon={<Ic.PencilIcon size={11} />} onClick={p.onEdit}>
                    {t("Edit")}
                </Btn>
                <ConfirmButton
                    label={t("Delete")}
                    confirmLabel={t("Confirm Delete")}
                    variant="ghost"
                    icon={<Ic.TrashIcon size={11} />}
                    onConfirm={p.onDelete}
                />
            </div>
        </article>
    );
}
