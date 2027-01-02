import type {
    ChannelBinding,
    TriggerKind,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useState } from "react";

import { useHarness, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { PlusIcon, RefreshIcon, TrashIcon } from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Field,
    Input,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../ui/Primitives.js";

export function BotTriggersPanel({
    sessionId,
    bindings,
}: {
    readonly sessionId: string;
    readonly bindings: readonly ChannelBinding[];
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    const [triggers, setTriggers] = useState<readonly TriggerRecord[]>([]);
    const [loading, setLoading] = useState(false);
    const [creating, setCreating] = useState(false);
    const [name, setName] = useState("");
    const [kind, setKind] = useState<TriggerKind>("cron");
    const [cronExpr, setCronExpr] = useState("0 9 * * *");
    const [intervalMin, setIntervalMin] = useState("60");
    const [atIso, setAtIso] = useState("");
    const [bindingId, setBindingId] = useState(bindings[0]?.id ?? "");
    const [prompt, setPrompt] = useState("");
    const [isolated, setIsolated] = useState(true);
    const [silentWhenOk, setSilentWhenOk] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const list = await client.automation.listTriggers({ sessionId });
            setTriggers(list);
        } finally {
            setLoading(false);
        }
    }, [client, sessionId]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        setBindingId((prev) =>
            prev && bindings.some((b) => b.id === prev) ? prev : (bindings[0]?.id ?? ""),
        );
    }, [sessionId, bindings]);

    const parsedIntervalMin = Number(intervalMin.trim());
    const canSubmit =
        Boolean(name.trim() && prompt.trim()) &&
        (kind !== "cron" || Boolean(cronExpr.trim())) &&
        (kind !== "interval" || (Number.isFinite(parsedIntervalMin) && parsedIntervalMin >= 1)) &&
        (kind !== "at" || (Boolean(atIso.trim()) && Number.isFinite(Date.parse(atIso.trim()))));

    const handleCreate = () => {
        if (!canSubmit) return;
        void run(async () => {
            const intervalMs =
                kind === "interval"
                    ? Math.max(60_000, Math.floor(parsedIntervalMin * 60_000))
                    : undefined;
            await client.automation.createTrigger({
                sessionId,
                name: name.trim(),
                kind,
                prompt: prompt.trim(),
                ...(kind === "cron" ? { cronExpression: cronExpr.trim() } : {}),
                ...(kind === "interval" && intervalMs ? { intervalMs } : {}),
                ...(kind === "at" && atIso.trim()
                    ? { at: new Date(atIso.trim()).toISOString(), once: true }
                    : {}),
                ...(bindingId ? { bindingId } : {}),
                isolated,
                silentWhenOk,
                enabled: true,
            });
            setName("");
            setPrompt("");
            setCreating(false);
            await load();
        }, t("Trigger created"));
    };

    const toggleEnabled = (tr: TriggerRecord, enabled: boolean) => {
        void run(async () => {
            await client.automation.updateTrigger({ triggerId: tr.id, enabled });
            await load();
        });
    };

    const fireNow = (triggerId: string) => {
        void run(async () => {
            await client.automation.fireTrigger({ triggerId });
            await load();
        }, t("Trigger fired"));
    };

    const remove = (triggerId: string) => {
        void run(async () => {
            await client.automation.deleteTrigger({ triggerId });
            await load();
        }, t("Trigger deleted"));
    };

    return (
        <div className={shell.botsDetailSection} data-testid="bot-triggers-panel">
            <div className={shell.botsInlineRow}>
                <span className={shell.botsSectionLabel}>
                    {`${t("Scheduled Triggers")} (${triggers.length})`}
                </span>
                <div className={shell.botsFlatRight}>
                    <Btn
                        variant="ghost"
                        size="xs"
                        icon={<RefreshIcon size={12} />}
                        disabled={loading}
                        onClick={() => void load()}
                    >
                        {t("Refresh")}
                    </Btn>
                    <Btn
                        variant="ghost"
                        size="xs"
                        icon={<PlusIcon size={12} />}
                        onClick={() => setCreating((v) => !v)}
                    >
                        {t("New Trigger")}
                    </Btn>
                </div>
            </div>

            {creating && (
                <div className={shell.botsBindingCard}>
                    <div className={shell.botsFormGrid}>
                        <Field label={t("Trigger Name")}>
                            <Input
                                value={name}
                                placeholder={t("e.g. Daily Morning Brief")}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </Field>
                        <Field label={t("Trigger Kind")}>
                            <SelectMenu
                                value={kind}
                                options={[
                                    { value: "cron", label: t("Cron Schedule") },
                                    { value: "interval", label: t("Fixed Interval") },
                                    { value: "at", label: t("One-Shot Time") },
                                ]}
                                onChange={(v) => setKind(v as TriggerKind)}
                            />
                        </Field>
                        {kind === "cron" && (
                            <Field label={t("Cron Expression")}>
                                <Input
                                    dir="ltr"
                                    value={cronExpr}
                                    placeholder="0 9 * * *"
                                    onChange={(e) => setCronExpr(e.target.value)}
                                />
                            </Field>
                        )}
                        {kind === "interval" && (
                            <Field label={t("Interval (minutes)")}>
                                <Input
                                    dir="ltr"
                                    value={intervalMin}
                                    placeholder="60"
                                    onChange={(e) => setIntervalMin(e.target.value)}
                                />
                            </Field>
                        )}
                        {kind === "at" && (
                            <Field label={t("Run At (ISO or local time)")}>
                                <Input
                                    dir="ltr"
                                    type="datetime-local"
                                    value={atIso}
                                    onChange={(e) => setAtIso(e.target.value)}
                                />
                            </Field>
                        )}
                        {bindings.length > 0 && (
                            <Field label={t("Target Channel Binding")}>
                                <SelectMenu
                                    value={bindingId}
                                    options={[
                                        { value: "", label: t("Session default") },
                                        ...bindings.map((b) => ({
                                            value: b.id,
                                            label: b.label || b.externalChatId,
                                        })),
                                    ]}
                                    onChange={(v) => setBindingId(v)}
                                />
                            </Field>
                        )}
                    </div>
                    <Field label={t("Prompt / Task Instruction")}>
                        <Textarea
                            rows={2}
                            value={prompt}
                            placeholder={t("What should the bot check or send when triggered?")}
                            onChange={(e) => setPrompt(e.target.value)}
                        />
                    </Field>
                    <div className={shell.botsInlineRow}>
                        <Switch
                            checked={isolated}
                            label={t("Run in isolated thread")}
                            onChange={setIsolated}
                        />
                        <Switch
                            checked={silentWhenOk}
                            label={t("Silent when nothing to report")}
                            onChange={setSilentWhenOk}
                        />
                        <Btn
                            variant="primary"
                            size="xs"
                            disabled={!canSubmit}
                            onClick={handleCreate}
                        >
                            {t("Create Trigger")}
                        </Btn>
                    </div>
                </div>
            )}

            {triggers.length === 0 ? (
                <span className={shell.botsFlatMeta}>{t("No scheduled triggers yet.")}</span>
            ) : (
                <div className={shell.botsFlatList}>
                    {triggers.map((tr) => (
                        <div key={tr.id} className={shell.botsFlatRow}>
                            <div className={shell.botsFlatMain}>
                                <div className={shell.botsFlatTitleRow}>
                                    <Tag variant={tr.enabled ? "emerald" : "neutral"}>
                                        {tr.kind}
                                    </Tag>
                                    <span className={shell.botsFlatTitle}>{tr.name}</span>
                                    <span className={`${shell.botsFlatMeta} h-mono`}>
                                        {tr.cronExpression ||
                                            tr.at ||
                                            (tr.intervalMs
                                                ? `${Math.round(tr.intervalMs / 60_000)}m`
                                                : "")}
                                    </span>
                                </div>
                                <span className={shell.botsFlatMeta}>
                                    {tr.prompt.slice(0, 90)}
                                    {tr.nextFireAt ? ` · next ${tr.nextFireAt.slice(0, 16)}` : ""}
                                </span>
                            </div>
                            <div className={shell.botsFlatRight}>
                                <Switch
                                    checked={tr.enabled}
                                    onChange={(v) => toggleEnabled(tr, v)}
                                />
                                <Btn variant="ghost" size="xs" onClick={() => fireNow(tr.id)}>
                                    {t("Run Now")}
                                </Btn>
                                <ConfirmButton
                                    iconOnly
                                    size="xs"
                                    variant="ghost"
                                    icon={<TrashIcon size={12} />}
                                    onConfirm={() => remove(tr.id)}
                                />
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
