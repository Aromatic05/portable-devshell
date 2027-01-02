import type {
    ChannelBinding,
    TriggerKind,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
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
import { useSeqAsync } from "./useChannelState.js";

export function BotTriggersPanel({
    sessionId,
    bindings,
}: {
    readonly sessionId: string;
    readonly bindings: readonly ChannelBinding[];
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const [creating, setCreating] = useState(false);
    const [form, setForm] = useState({
        name: "",
        kind: "cron" as TriggerKind,
        cronExpr: "0 9 * * *",
        intervalMin: "60",
        atIso: "",
        bindingId: bindings[0]?.id ?? "",
        prompt: "",
        isolated: true,
        silentWhenOk: false,
    });
    const set = (patch: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...patch }));

    const loadTriggers = useCallback(
        () => client.automation.listTriggers({ sessionId }).catch(() => [] as TriggerRecord[]),
        [client, sessionId],
    );
    const {
        data: triggers,
        loading,
        reload: load,
    } = useSeqAsync<readonly TriggerRecord[]>(loadTriggers, []);

    useEffect(() => {
        setForm((prev) => ({
            ...prev,
            bindingId:
                prev.bindingId && bindings.some((b) => b.id === prev.bindingId)
                    ? prev.bindingId
                    : (bindings[0]?.id ?? ""),
        }));
    }, [sessionId, bindings]);

    const parsedIntervalMin = Number(form.intervalMin.trim());
    const canSubmit =
        Boolean(form.name.trim() && form.prompt.trim()) &&
        (form.kind !== "cron" || Boolean(form.cronExpr.trim())) &&
        (form.kind !== "interval" ||
            (Number.isFinite(parsedIntervalMin) && parsedIntervalMin >= 1)) &&
        (form.kind !== "at" ||
            (Boolean(form.atIso.trim()) && Number.isFinite(Date.parse(form.atIso.trim()))));

    const handleCreate = () => {
        if (!canSubmit) return;
        void run(async () => {
            const intervalMs =
                form.kind === "interval"
                    ? Math.max(60_000, Math.floor(parsedIntervalMin * 60_000))
                    : undefined;
            await client.automation.createTrigger({
                sessionId,
                name: form.name.trim(),
                kind: form.kind,
                prompt: form.prompt.trim(),
                ...(form.kind === "cron" ? { cronExpression: form.cronExpr.trim() } : {}),
                ...(form.kind === "interval" && intervalMs ? { intervalMs } : {}),
                ...(form.kind === "at" && form.atIso.trim()
                    ? { at: new Date(form.atIso.trim()).toISOString(), once: true }
                    : {}),
                ...(form.bindingId ? { bindingId: form.bindingId } : {}),
                isolated: form.isolated,
                silentWhenOk: form.silentWhenOk,
                enabled: true,
            });
            set({ name: "", prompt: "" });
            setCreating(false);
            await load();
        }, t("Trigger created"));
    };

    return (
        <div className={shell.botsDetailSection} data-testid="bot-triggers-panel">
            <div className={shell.botsInlineRow}>
                <span
                    className={shell.botsSectionLabel}
                >{`${t("Scheduled Triggers")} (${triggers.length})`}</span>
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
                                value={form.name}
                                placeholder={t("e.g. Daily Morning Brief")}
                                onChange={(e) => set({ name: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Trigger Kind")}>
                            <SelectMenu
                                value={form.kind}
                                options={[
                                    { value: "cron", label: t("Cron Schedule") },
                                    { value: "interval", label: t("Fixed Interval") },
                                    { value: "at", label: t("One-Shot Time") },
                                ]}
                                onChange={(v) => set({ kind: v as TriggerKind })}
                            />
                        </Field>
                        {form.kind === "cron" && (
                            <Field label={t("Cron Expression")}>
                                <Input
                                    dir="ltr"
                                    value={form.cronExpr}
                                    placeholder="0 9 * * *"
                                    onChange={(e) => set({ cronExpr: e.target.value })}
                                />
                            </Field>
                        )}
                        {form.kind === "interval" && (
                            <Field label={t("Interval (minutes)")}>
                                <Input
                                    dir="ltr"
                                    value={form.intervalMin}
                                    placeholder="60"
                                    onChange={(e) => set({ intervalMin: e.target.value })}
                                />
                            </Field>
                        )}
                        {form.kind === "at" && (
                            <Field label={t("Run At (ISO or local time)")}>
                                <Input
                                    dir="ltr"
                                    type="datetime-local"
                                    value={form.atIso}
                                    onChange={(e) => set({ atIso: e.target.value })}
                                />
                            </Field>
                        )}
                        {bindings.length > 0 && (
                            <Field label={t("Target Channel Binding")}>
                                <SelectMenu
                                    value={form.bindingId}
                                    options={[
                                        { value: "", label: t("Session default") },
                                        ...bindings.map((b) => ({
                                            value: b.id,
                                            label: b.label || b.externalChatId,
                                        })),
                                    ]}
                                    onChange={(bindingId) => set({ bindingId })}
                                />
                            </Field>
                        )}
                    </div>
                    <Field label={t("Prompt / Task Instruction")}>
                        <Textarea
                            rows={2}
                            value={form.prompt}
                            placeholder={t("What should the bot check or send when triggered?")}
                            onChange={(e) => set({ prompt: e.target.value })}
                        />
                    </Field>
                    <div className={shell.botsInlineRow}>
                        <Switch
                            checked={form.isolated}
                            label={t("Run in isolated thread")}
                            onChange={(isolated) => set({ isolated })}
                        />
                        <Switch
                            checked={form.silentWhenOk}
                            label={t("Silent when nothing to report")}
                            onChange={(silentWhenOk) => set({ silentWhenOk })}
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
                                    onChange={(enabled) =>
                                        void run(async () => {
                                            await client.automation.updateTrigger({
                                                triggerId: tr.id,
                                                enabled,
                                            });
                                            await load();
                                        })
                                    }
                                />
                                <Btn
                                    variant="ghost"
                                    size="xs"
                                    onClick={() =>
                                        void run(async () => {
                                            await client.automation.fireTrigger({
                                                triggerId: tr.id,
                                            });
                                            await load();
                                        }, t("Trigger fired"))
                                    }
                                >
                                    {t("Run Now")}
                                </Btn>
                                <ConfirmButton
                                    iconOnly
                                    size="xs"
                                    variant="ghost"
                                    icon={<TrashIcon size={12} />}
                                    onConfirm={() =>
                                        void run(async () => {
                                            await client.automation.deleteTrigger({
                                                triggerId: tr.id,
                                            });
                                            await load();
                                        }, t("Trigger deleted"))
                                    }
                                />
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
