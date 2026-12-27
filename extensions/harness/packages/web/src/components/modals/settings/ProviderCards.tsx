import type * as C from "@portable-devshell/harness-contracts";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Input } from "../../ui/Input.js";
import {
    Btn,
    FieldGrid,
    FieldRow,
    fld,
    formatCheckedAgo,
    formatCooldown,
    IconBtn,
    Tag,
    useQuotaCooldown,
} from "../../ui/Primitives.js";
import { SpinBtn } from "./SettingsLeftRail.js";

const CAPABILITIES: ReadonlyArray<readonly [keyof C.DriverCapabilities, string]> = [
    ["streaming", "Streaming"],
    ["thinking", "Thinking"],
    ["resume", "Resume"],
    ["steer", "Steer"],
    ["fork", "Fork"],
    ["rollbackConversation", "Rollback"],
    ["approvalInterception", "Approvals"],
    ["mcpInjection", "MCP Injection"],
    ["disableBuiltinTools", "Strict Sandbox"],
];

const EXTRA_ENV_PRESETS: ReadonlyArray<readonly [string, string]> = [
    ["CLAUDE_CONFIG_DIR", "~/.claude-work"],
    ["CODEX_HOME", "~/.codex-alt"],
    ["AGY_ACCOUNT", "work"],
];

export interface EnvKvRow {
    id: string;
    key: string;
    value: string;
}

export const envToRec = (rows: readonly EnvKvRow[]) => {
    const o: Record<string, string> = {};
    for (const r of rows) if (r.key.trim()) o[r.key.trim()] = r.value;
    return Object.keys(o).length ? o : undefined;
};

const recToEnv = (env?: Readonly<Record<string, string>>): EnvKvRow[] =>
    Object.entries(env ?? {}).map(([key, value], i) => ({ id: `env-${i}-${key}`, key, value }));

export const makeProvDraft = (e?: C.DriverStatusEntry) => ({
    id: e?.config.id ?? "",
    name: e?.config.name ?? "",
    driver: (e?.config.driver ?? "native") as C.DriverKind,
    enabled: e?.config.enabled ?? true,
    model: e?.config.model ?? "",
    customModels: [...(e?.config.models ?? [])],
    newCustomModel: "",
    accountTag: e?.config.accountTag ?? "",
    command: e?.config.command ?? "",
    argsText: (e?.config.args ?? []).join(", "),
    apiProtocol: (e?.config.apiProtocol ?? "openai-responses") as C.ApiProtocol,
    apiBaseUrl: e?.config.apiBaseUrl ?? "",
    envKeysText: (e?.config.envKeys ?? []).join(", "),
    extraEnvRows: recToEnv(e?.config.extraEnv),
    defaultApprovalProfile: (e?.config.defaultApprovalProfile ?? "") as C.ApprovalProfile | "",
    defaultExecutionMode: (e?.config.defaultExecutionMode ?? "") as C.ExecutionMode | "",
    defaultReasoningEffort: (e?.config.defaultReasoningEffort ?? "") as C.ReasoningEffort | "",
});

export type ProvDraft = ReturnType<typeof makeProvDraft>;
export const provSignature = (d: ProvDraft) =>
    JSON.stringify({ ...d, newCustomModel: "", extraEnvRows: envToRec(d.extraEnvRows) ?? {} });

export function ProviderEnvCard({
    d,
    patch,
}: {
    d: ProvDraft;
    patch: (u: Partial<ProvDraft>) => void;
}) {
    const { t } = useI18n();
    const addEnv = (preset?: string) => {
        if (preset && d.extraEnvRows.some((r) => r.key.trim() === preset)) return;
        const id = `env-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        patch({ extraEnvRows: [...d.extraEnvRows, { id, key: preset ?? "", value: "" }] });
    };
    const setRow = (id: string, u: Partial<EnvKvRow>) =>
        patch({ extraEnvRows: d.extraEnvRows.map((r) => (r.id === id ? { ...r, ...u } : r)) });
    return (
        <div id="provider-extra-env" className="settings-card env-kv-section">
            <h4 className="settings-subhead">{t("Auth Env Keys & Custom Environment")}</h4>
            <FieldGrid
                draft={d}
                patch={patch}
                rows={[
                    fld(
                        "envKeysText",
                        t("Auth Env Keys (comma separated)"),
                        "provider-env-keys",
                        "OPENAI_API_KEY, ANTHROPIC_API_KEY",
                        {
                            dir: "ltr",
                        },
                    ),
                ]}
            />
            <div className="env-kv-presets">
                <span className="settings-muted">{t("extraEnv presets:")}</span>
                {EXTRA_ENV_PRESETS.map(([k, hint]) => (
                    <button
                        key={k}
                        type="button"
                        className="starter-rule-chip mono"
                        title={`Add ${k} (e.g. ${hint})`}
                        onClick={() => addEnv(k)}
                    >
                        <Ic.PlusIcon size={10} />
                        <span>{k}</span>
                    </button>
                ))}
                <Btn variant="ghost" icon={<Ic.PlusIcon size={11} />} onClick={() => addEnv()}>
                    {t("Add Variable")}
                </Btn>
            </div>
            {d.extraEnvRows.length > 0 && (
                <div className="settings-list">
                    {d.extraEnvRows.map((row) => (
                        <div key={row.id} className="env-kv-row">
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label="Environment variable name"
                                placeholder="ENV_KEY"
                                value={row.key}
                                onChange={(e) => setRow(row.id, { key: e.target.value })}
                            />
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label={`Value for ${row.key || "environment variable"}`}
                                placeholder={
                                    EXTRA_ENV_PRESETS.find(([k]) => k === row.key)?.[1] ?? "value"
                                }
                                value={row.value}
                                onChange={(e) => setRow(row.id, { value: e.target.value })}
                            />
                            <IconBtn
                                label={`Remove ${row.key || "environment variable"}`}
                                onClick={() =>
                                    patch({
                                        extraEnvRows: d.extraEnvRows.filter((r) => r.id !== row.id),
                                    })
                                }
                            >
                                <Ic.TrashIcon size={12} />
                            </IconBtn>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

export function ProviderModelsCard(p: {
    d: ProvDraft;
    patch: (u: Partial<ProvDraft>) => void;
    entry?: C.DriverStatusEntry;
    creating: boolean;
    busy: boolean;
    onRefreshModels: () => void;
}) {
    const { t } = useI18n();
    const { d, patch, entry } = p;
    const addModel = () => {
        const m = d.newCustomModel.trim();
        if (m)
            patch({
                customModels: d.customModels.includes(m) ? d.customModels : [...d.customModels, m],
                newCustomModel: "",
            });
    };
    return (
        <div id="provider-models" className="settings-card">
            <div className="settings-card-row">
                <div>
                    <h4 className="settings-subhead">
                        {t("Models & Custom Models")}
                        {entry?.models
                            ? ` ${t("({count} discovered)", { count: entry.models.length })}`
                            : ""}
                    </h4>
                    <div className="settings-muted">
                        {t("Click any model to set it as this provider's Default Model.")}
                    </div>
                </div>
                {!p.creating && entry && (
                    <SpinBtn
                        busy={p.busy}
                        iconSize={11}
                        label={t(p.busy ? "Refreshing..." : "Refresh Models")}
                        onClick={p.onRefreshModels}
                    />
                )}
            </div>
            {!p.creating && entry?.models && entry.models.length > 0 && (
                <div className="provider-models-grid">
                    {entry.models.map((m) => (
                        <button
                            key={m.id}
                            type="button"
                            className={`provider-model-card${d.model === m.id ? " provider-model-card--selected" : ""}`}
                            onClick={() => patch({ model: m.id })}
                        >
                            <div className="provider-model-card-head">
                                <span className="provider-model-card-name">{m.label ?? m.id}</span>
                                {d.model === m.id && <Ic.CheckIcon size={12} />}
                            </div>
                            {m.label && m.label !== m.id && (
                                <span className="provider-model-card-id mono" dir="ltr">
                                    {m.id}
                                </span>
                            )}
                            <div className="provider-model-card-meta">
                                {m.contextWindow !== undefined && (
                                    <Tag mono>{Fmt.formatCompactNumber(m.contextWindow)}</Tag>
                                )}
                                {m.reasoningLevels?.length ? (
                                    <Tag variant="violet">{m.reasoningLevels.length} reasoning</Tag>
                                ) : null}
                                {m.supportsVision && <Tag variant="blue">Vision</Tag>}
                            </div>
                        </button>
                    ))}
                </div>
            )}
            <FieldRow label={t("Custom Model IDs")} htmlFor="provider-custom-model-input">
                <div className="custom-models-add-row">
                    <Input
                        id="provider-custom-model-input"
                        size="sm"
                        dir="ltr"
                        placeholder={t("Add custom model ID...")}
                        value={d.newCustomModel}
                        onChange={(e) => patch({ newCustomModel: e.target.value })}
                        onKeyDown={(e) => {
                            if (
                                e.key === "Enter" &&
                                !e.nativeEvent.isComposing &&
                                e.keyCode !== 229
                            ) {
                                e.preventDefault();
                                addModel();
                            }
                        }}
                    />
                    <Btn
                        size="sm"
                        disabled={!d.newCustomModel.trim()}
                        icon={<Ic.PlusIcon size={12} />}
                        onClick={addModel}
                    >
                        {t("Add")}
                    </Btn>
                </div>
            </FieldRow>
            {d.customModels.length > 0 && (
                <div className="custom-model-chips">
                    {d.customModels.map((mid) => (
                        <span
                            key={mid}
                            className={`custom-model-chip mono${d.model === mid ? " custom-model-chip--active" : ""}`}
                        >
                            <button
                                type="button"
                                className="custom-model-chip-select"
                                title={t("Set as Default Model")}
                                onClick={() => patch({ model: mid })}
                            >
                                {mid}
                            </button>
                            <button
                                type="button"
                                className="custom-model-chip-remove"
                                aria-label={`Remove custom model ${mid}`}
                                onClick={() =>
                                    patch({ customModels: d.customModels.filter((x) => x !== mid) })
                                }
                            >
                                <Ic.XIcon size={10} />
                            </button>
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
}

export function ProviderQuotaAndCaps(p: {
    entry: C.DriverStatusEntry;
    busy: boolean;
    onRefreshUsage: () => void;
}) {
    const { t } = useI18n();
    const ul = p.entry.usageLimits;
    const { cooldownSec, nowMs, refreshNow } = useQuotaCooldown(ul);
    const ulChecked = formatCheckedAgo(ul?.checkedAt, nowMs);
    return (
        <>
            <div id="provider-quota-usage" className="settings-card">
                <div className="settings-card-row">
                    <div className="settings-card-left">
                        <h4 className="settings-subhead">{t("Quota & Usage Limits")}</h4>
                        {ul && (
                            <Tag>{t(ul.source === "passive_stream" ? "Passive" : "Manual")}</Tag>
                        )}
                        {ulChecked && (
                            <span className="settings-muted tabular-nums">{ulChecked}</span>
                        )}
                    </div>
                    <SpinBtn
                        busy={p.busy}
                        disabled={p.busy || cooldownSec > 0}
                        iconSize={11}
                        label={
                            p.busy
                                ? t("Checking...")
                                : cooldownSec > 0
                                  ? t("Cooldown {cd}", { cd: formatCooldown(cooldownSec) })
                                  : t("Refresh Quota")
                        }
                        onClick={() => {
                            p.onRefreshUsage();
                            refreshNow();
                        }}
                    />
                </div>
                {ul?.unsupported ? (
                    <div className="settings-muted">
                        {ul.message ?? t("Unsupported on custom endpoint")}
                    </div>
                ) : ul?.windows.length ? (
                    <div className="quota-windows-list">
                        {ul.windows.map((w) => {
                            const used = Math.max(0, Math.min(100, w.usedPercent));
                            const rem = Math.max(0, Math.min(100, w.remainingPercent));
                            const tone =
                                w.remainingPercent <= 15
                                    ? "crit"
                                    : w.remainingPercent <= 35
                                      ? "warn"
                                      : "ok";
                            return (
                                <div key={w.id} className="quota-window-item">
                                    <div className="quota-window-header">
                                        <span className="quota-window-label">
                                            <span>{w.label}</span>
                                            <Tag>{w.kind}</Tag>
                                        </span>
                                        <span className="quota-window-stats">
                                            <span>
                                                {t("{rem}% remaining", { rem: Math.round(rem) })}
                                            </span>
                                            <span>
                                                {t("({used}% used)", { used: Math.round(used) })}
                                            </span>
                                            {w.resetsAt && (
                                                <span>
                                                    ·{" "}
                                                    {t("Resets {time}", {
                                                        time: Fmt.formatTimeShort(w.resetsAt),
                                                    })}
                                                </span>
                                            )}
                                        </span>
                                    </div>
                                    <div className="quota-bar-track">
                                        <div
                                            className={`quota-bar-fill quota-bar-fill--${tone}`}
                                            style={{ width: `${used}%` }}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="settings-muted">
                        {ul?.message ??
                            p.entry.quotaSummary ??
                            t("No cached quota snapshot yet. Use Refresh Quota to check manually.")}
                    </div>
                )}
            </div>
            <div id="provider-capabilities" className="provider-caps-section">
                <h4 className="settings-subhead">{t("Capabilities")}</h4>
                <div className="cap-grid">
                    {CAPABILITIES.map(([k, label]) => (
                        <span
                            key={k}
                            className={`cap-pill${p.entry.capabilities[k] ? " cap-pill--yes" : " cap-pill--no"}`}
                        >
                            <span>{p.entry.capabilities[k] ? "✓" : "–"}</span>
                            <span>{t(label)}</span>
                        </span>
                    ))}
                </div>
            </div>
        </>
    );
}
