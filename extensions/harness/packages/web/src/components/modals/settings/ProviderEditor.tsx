import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import type { PopoverMenuOption } from "../../ui/PopoverMenu.js";
import {
    APPROVAL_OPTS,
    Btn,
    ConfirmButton,
    EXEC_OPTS,
    FieldGrid,
    fld,
    menuFld,
    mkOpts,
    parseCommaList,
    REASONING_OPTS,
    swFld,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
    type FieldSpec,
} from "../../ui/Primitives.js";
import {
    envToRec,
    makeProvDraft,
    ProviderEnvCard,
    ProviderModelsCard,
    ProviderQuotaAndCaps,
    provSignature,
    type ProvDraft,
} from "./ProviderCards.js";
import { ErrBox, SpinBtn } from "./SettingsLeftRail.js";

const API_PROTOCOL_OPTS = mkOpts([
    ["openai-responses", "OpenAI Responses", "openai-responses (default)"],
    ["anthropic-messages", "Anthropic Messages", "anthropic-messages"],
    ["openai-chat", "OpenAI Chat Completions", "openai-chat"],
    ["google-gemini", "Google Gemini", "google-gemini"],
]);
const withInherit = (
    opts: readonly PopoverMenuOption[],
    desc: string,
): readonly PopoverMenuOption[] => [{ value: "", label: "Inherit", description: desc }, ...opts];
const PROV_APPROVAL_OPTS = withInherit(APPROVAL_OPTS, "Use project or workspace default");
const PROV_EXEC_OPTS = withInherit(EXEC_OPTS, "Use global or project default");
const PROV_REASONING_OPTS = withInherit(REASONING_OPTS, "Use model default");
const optStr = (s: string) => s.trim() || undefined;
const optArr = (a: string[]) => (a.length ? a : undefined);

export function ProviderEditor(p: {
    client: HarnessClient;
    onSafe: (pr: Promise<unknown>) => Promise<void>;
    entry?: C.DriverStatusEntry;
    creating: boolean;
    canDelete: boolean;
    onCancelCreate: () => void;
    onDirtyChange?: (dirty: boolean) => void;
}) {
    const { t } = useI18n();
    const { entry, creating } = p;
    const [d, patch, reset] = useDraftState(() => makeProvDraft(entry));
    const [busyKind, setBusyKind] = useState<"" | "save" | "probe" | "models" | "usage">("");
    const action = useAsyncAction();

    useEffect(() => {
        if (!creating && entry) patch({ enabled: entry.config.enabled });
    }, [creating, entry?.config.enabled]);

    const isDirty = useMemo(
        () =>
            creating
                ? [d.name, d.model, d.command, d.apiBaseUrl].some((s) => Boolean(s.trim())) ||
                  d.customModels.length > 0 ||
                  d.extraEnvRows.some((r) => Boolean(r.key.trim() || r.value))
                : Boolean(entry && provSignature(d) !== provSignature(makeProvDraft(entry))),
        [creating, entry, d],
    );
    useEffect(() => {
        p.onDirtyChange?.(isDirty);
    }, [isDirty, p.onDirtyChange]);

    const runKind = (k: typeof busyKind, fn: () => Promise<unknown>, successHint?: string) => {
        setBusyKind(k);
        return action
            .run(
                async () => {
                    await fn();
                    return true;
                },
                { successHint },
            )
            .finally(() => setBusyKind(""));
    };

    const drvOpts = useMemo<PopoverMenuOption[]>(
        () =>
            (["native", "claude", "codex", "acp"] as const).map((k) => ({
                value: k,
                label: Fmt.formatDriverLabel(k),
                icon: <Ic.ProviderGlyph driver={k} size={13} />,
            })),
        [],
    );

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        if (!d.name.trim()) return action.setError(t("Display name is required."));
        const id =
            d.id.trim() ||
            `drv-${d.driver}-${d.name
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9]+/gu, "-")}`;
        const models = [...new Set(d.customModels.map((m) => m.trim()).filter(Boolean))];
        const ok = await runKind(
            "save",
            () =>
                p.client.upsertDriver({
                    ...(entry?.config ?? {}),
                    id,
                    name: d.name.trim(),
                    driver: d.driver,
                    enabled: d.enabled,
                    model: optStr(d.model),
                    models: optArr(models),
                    accountTag: d.accountTag.trim().slice(0, 2) || undefined,
                    command: optStr(d.command),
                    args: optArr(parseCommaList(d.argsText)),
                    apiProtocol: d.driver === "native" ? d.apiProtocol : undefined,
                    apiBaseUrl: d.driver === "native" ? optStr(d.apiBaseUrl) : undefined,
                    envKeys: optArr(parseCommaList(d.envKeysText)),
                    extraEnv: envToRec(d.extraEnvRows),
                    defaultApprovalProfile: d.defaultApprovalProfile || undefined,
                    defaultExecutionMode: d.defaultExecutionMode || undefined,
                    defaultReasoningEffort: d.defaultReasoningEffort || undefined,
                }),
            t("Provider saved"),
        );
        if (ok && creating) p.onCancelCreate();
    };

    const cliPh = d.driver === "claude" ? "claude" : d.driver === "codex" ? "codex" : "agy";
    type Rows = (FieldSpec<ProvDraft> | readonly FieldSpec<ProvDraft>[])[];
    const idRows: Rows = [
        [
            fld("name", t("Display Name"), "provider-name", "Claude Code CLI", { required: true }),
            menuFld("driver", t("Driver Kind"), "provider-kind", drvOpts, { disabled: !creating }),
        ],
        [
            fld("accountTag", t("Account Tag (2 chars)"), "provider-tag", "AN", {
                dir: "ltr",
                maxLength: 2,
            }),
            creating
                ? fld("id", t("Instance ID (optional)"), "provider-id", "drv-custom-1", {
                      dir: "ltr",
                  })
                : {
                      key: "inst-id",
                      render: (
                          <div className="form-field">
                              <span className="form-label">{t("Instance ID")}</span>
                              <span className="settings-muted mono" dir="ltr">
                                  {entry?.config.id}
                              </span>
                          </div>
                      ),
                  },
        ],
        swFld("enabled", t("Enable this provider for sessions")),
    ];
    const transportRows: Rows = [
        d.driver === "native"
            ? [
                  menuFld(
                      "apiProtocol",
                      t("API Protocol"),
                      "provider-api-protocol",
                      API_PROTOCOL_OPTS,
                  ),
                  fld(
                      "apiBaseUrl",
                      t("API Base URL (optional)"),
                      "provider-endpoint",
                      "https://api.openai.com/v1",
                      { dir: "ltr" },
                  ),
              ]
            : [
                  fld("command", t("CLI Command (optional)"), "provider-command", cliPh, {
                      dir: "ltr",
                  }),
                  fld(
                      "argsText",
                      t("CLI Args (comma or newline separated)"),
                      "provider-args",
                      "--flag, value",
                      { dir: "ltr" },
                  ),
              ],
    ];
    const tm = (opts: readonly PopoverMenuOption[]) => translateOpts(opts, t);
    const defaultRows: Rows = [
        [
            fld(
                "model",
                t("Default Model"),
                "provider-model",
                entry?.models?.[0]?.id ?? d.customModels[0] ?? t("Enter model ID"),
                {
                    dir: "ltr",
                    wrapperId: "provider-default-model",
                },
            ),
            menuFld(
                "defaultExecutionMode",
                t("Default Execution Mode"),
                "provider-exec-mode",
                tm(PROV_EXEC_OPTS),
                {
                    wrapperId: "provider-execution-mode",
                },
            ),
        ],
        [
            menuFld(
                "defaultApprovalProfile",
                t("Default Approval Profile"),
                "provider-approval",
                tm(PROV_APPROVAL_OPTS),
                {
                    wrapperId: "provider-approval-profile",
                },
            ),
            menuFld(
                "defaultReasoningEffort",
                t("Default Reasoning Effort"),
                "provider-reasoning",
                tm(PROV_REASONING_OPTS),
                {
                    wrapperId: "provider-reasoning-effort",
                },
            ),
        ],
    ];

    return (
        <div className="provider-detail">
            <div className="provider-detail-header">
                <div className="provider-detail-title-wrap">
                    <Ic.ProviderGlyph
                        driver={d.driver}
                        hint={`${d.name} ${d.command}`}
                        accountTag={d.accountTag}
                        size={18}
                    />
                    <div>
                        <h3 className="settings-section-title">
                            {creating
                                ? t("Add Agent Provider")
                                : (entry?.config.name ?? t("Provider"))}
                        </h3>
                        {!creating && entry && (
                            <div className="settings-section-sub" dir="ltr">
                                {Fmt.formatDriverLabel(entry.config.driver)}
                                {entry.version ? ` v${entry.version}` : ""}
                                {entry.accountLabel ? ` · ${entry.accountLabel}` : ""}
                                {entry.detail ? ` · ${entry.detail}` : ""}
                            </div>
                        )}
                    </div>
                </div>
                {!creating && entry && (
                    <div className="provider-detail-header-right">
                        {isDirty ? (
                            <Tag variant="amber">{t("Unsaved changes")}</Tag>
                        ) : action.hint ? (
                            <Tag variant="emerald">{action.hint}</Tag>
                        ) : null}
                        <SpinBtn
                            busy={busyKind === "probe"}
                            label={t(busyKind === "probe" ? "Probing..." : "Refresh Probe")}
                            onClick={() =>
                                void runKind("probe", () =>
                                    p.onSafe(p.client.probeDrivers(entry.config.id)),
                                )
                            }
                        />
                        <Tag variant={entry.available ? "emerald" : "rose"}>
                            {t(entry.available ? "Available" : "Unavailable")}
                        </Tag>
                    </div>
                )}
            </div>
            <ErrBox error={action.error} />
            <form className="settings-form" onSubmit={(e) => void submit(e)}>
                <div id="provider-identity" className="settings-card">
                    <FieldGrid draft={d} patch={patch} rows={idRows} />
                </div>
                <div id="provider-transport" className="settings-card">
                    <h4 className="settings-subhead">
                        {t(
                            d.driver === "native"
                                ? "API Protocol & Endpoint"
                                : "CLI Command & Arguments",
                        )}
                    </h4>
                    <FieldGrid draft={d} patch={patch} rows={transportRows} />
                </div>
                <div id="provider-defaults" className="settings-card">
                    <h4 className="settings-subhead">{t("Session Defaults")}</h4>
                    <FieldGrid draft={d} patch={patch} rows={defaultRows} />
                </div>
                <ProviderEnvCard d={d} patch={patch} />
                <ProviderModelsCard
                    d={d}
                    patch={patch}
                    entry={entry}
                    creating={creating}
                    busy={busyKind === "models"}
                    onRefreshModels={() =>
                        entry &&
                        void runKind("models", () =>
                            p.onSafe(p.client.refreshDriverModels(entry.config.id)),
                        )
                    }
                />
                <div className="settings-form-actions">
                    {creating ? (
                        <Btn variant="ghost" size="sm" onClick={p.onCancelCreate}>
                            {t("Cancel")}
                        </Btn>
                    ) : p.canDelete && entry ? (
                        <ConfirmButton
                            label={t("Remove")}
                            confirmLabel={t("Confirm Remove")}
                            variant="danger"
                            size="sm"
                            disabled={busyKind === "save"}
                            icon={<Ic.TrashIcon size={12} />}
                            onConfirm={() =>
                                runKind("save", () =>
                                    p.onSafe(p.client.deleteDriver(entry.config.id)),
                                )
                            }
                        />
                    ) : (
                        <span />
                    )}
                    <div className="settings-card-actions">
                        {!creating && isDirty && (
                            <Btn
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                    reset(makeProvDraft(entry));
                                    action.clear();
                                }}
                            >
                                {t("Reset")}
                            </Btn>
                        )}
                        <Btn
                            variant="primary"
                            size="sm"
                            type="submit"
                            disabled={busyKind === "save"}
                        >
                            {t(
                                busyKind === "save"
                                    ? "Saving..."
                                    : creating
                                      ? "Add Provider"
                                      : "Save Changes",
                            )}
                        </Btn>
                    </div>
                </div>
            </form>
            {!creating && entry && (
                <ProviderQuotaAndCaps
                    entry={entry}
                    busy={busyKind === "usage"}
                    onRefreshUsage={() =>
                        void runKind("usage", () =>
                            p.onSafe(p.client.refreshDriverUsage(entry.config.id)),
                        )
                    }
                />
            )}
        </div>
    );
}
