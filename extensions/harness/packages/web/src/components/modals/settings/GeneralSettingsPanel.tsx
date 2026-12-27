import type * as C from "@portable-devshell/harness-contracts";
import { useMemo } from "react";
import { useI18n, type Locale } from "../../../lib/i18n.js";
import type { ThemeMode } from "../../../lib/theme.js";
import * as Ic from "../../ui/Icons.js";
import { Input } from "../../ui/Input.js";
import { PopoverMenu } from "../../ui/PopoverMenu.js";
import { Btn, buildDriverMenuOptions, translateOpts } from "../../ui/Primitives.js";
import { Switch } from "../../ui/Switch.js";
import { ErrBox, SecGroup } from "./SettingsLeftRail.js";
import { GENERAL_SECTIONS, SHORTCUTS } from "./SettingsSearchIndex.js";

export function GeneralSettingsPanel(p: {
    gs: C.GlobalSettings;
    drivers: readonly C.DriverStatusEntry[];
    hasMod: boolean;
    busy: boolean;
    error?: string;
    theme: ThemeMode;
    onPatch: (patch: C.GlobalSettingsPatch) => void;
    onReset: () => void;
    onChangeTheme: (t: ThemeMode) => void;
}) {
    const { locale, t, setLocale } = useI18n();
    const { gs, drivers, busy } = p;
    const driverOpts = useMemo(
        () => buildDriverMenuOptions(drivers, { autoLabel: "Auto (default driver)" }),
        [drivers, t],
    );
    return (
        <div className="settings-stack" data-testid="global-general-panel">
            <div className="settings-general-header">
                <div>
                    <h3 className="settings-section-title">{t("General & Defaults")}</h3>
                    <div className="settings-section-sub">
                        {t(
                            "Workspace-wide defaults for permissions, DevShell tool exposure, composer behavior, and alerts.",
                        )}
                    </div>
                </div>
                <Btn
                    variant="ghost"
                    disabled={!p.hasMod || busy}
                    icon={<Ic.RotateCcwIcon size={12} />}
                    onClick={p.onReset}
                >
                    {t("Restore defaults")}
                </Btn>
            </div>
            <ErrBox error={p.error} />
            <SecGroup id="global-language" title={t("Language")}>
                <div className="settings-card settings-rows-card">
                    <div className="settings-row">
                        <div className="settings-row-copy">
                            <div className="settings-row-label">{t("Interface language")}</div>
                            <div className="settings-row-desc">
                                {t("Switch WebUI display language immediately without reloading.")}
                            </div>
                        </div>
                        <div className="settings-row-control">
                            <div
                                className="settings-segmented"
                                role="group"
                                aria-label={t("Language")}
                                data-testid="settings-language-selector"
                            >
                                {(
                                    [
                                        ["zh-CN", "中文"],
                                        ["en", "English"],
                                    ] as readonly [Locale, string][]
                                ).map(([val, label]) => (
                                    <button
                                        key={val}
                                        type="button"
                                        aria-pressed={locale === val}
                                        className={`settings-segmented-btn${locale === val ? " settings-segmented-btn--active" : ""}`}
                                        onClick={() => setLocale(val)}
                                    >
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </SecGroup>
            {GENERAL_SECTIONS.map((sec) => (
                <SecGroup key={sec.id} id={sec.id} title={t(sec.title)}>
                    <div className="settings-card settings-rows-card">
                        {sec.rows.map((row) => (
                            <div key={row.key} id={row.id} className="settings-row">
                                <div className="settings-row-copy">
                                    <div className="settings-row-label">{t(row.label)}</div>
                                    <div className="settings-row-desc">
                                        {row.key === "defaultApprovalProfile" &&
                                        gs.defaultApprovalProfile === "full-auto" ? (
                                            <span className="settings-row-warning">
                                                {t(
                                                    "Full Access grants unattended file and command execution without approval prompts.",
                                                )}
                                            </span>
                                        ) : (
                                            t(row.desc)
                                        )}
                                    </div>
                                </div>
                                <div
                                    className={`settings-row-control${row.kind === "menu" || row.kind === "driver" || row.kind === "text" ? " settings-row-control--menu" : ""}`}
                                >
                                    {row.kind === "switch" ? (
                                        <Switch
                                            checked={Boolean(gs[row.key])}
                                            disabled={busy}
                                            ariaLabel={t(row.label)}
                                            onChange={(v) =>
                                                p.onPatch({ [row.key]: v } as C.GlobalSettingsPatch)
                                            }
                                        />
                                    ) : row.kind === "text" ? (
                                        <Input
                                            size="sm"
                                            aria-label={t(row.label)}
                                            placeholder={
                                                row.placeholder ? t(row.placeholder) : undefined
                                            }
                                            disabled={busy}
                                            defaultValue={String(gs[row.key] ?? "")}
                                            key={`${row.key}:${String(gs[row.key] ?? "")}`}
                                            onBlur={(e) => {
                                                const v = e.target.value.trim();
                                                if (v !== String(gs[row.key] ?? ""))
                                                    p.onPatch({
                                                        [row.key]: v || undefined,
                                                    } as C.GlobalSettingsPatch);
                                            }}
                                        />
                                    ) : row.kind === "driver" || row.kind === "menu" ? (
                                        <PopoverMenu
                                            ariaLabel={t(row.label)}
                                            size="sm"
                                            disabled={busy}
                                            value={String(gs[row.key] ?? "")}
                                            options={
                                                row.kind === "driver"
                                                    ? driverOpts
                                                    : translateOpts(row.menu ?? [], t)
                                            }
                                            onChange={(v) =>
                                                p.onPatch({
                                                    [row.key]:
                                                        row.kind === "driver" ? v || undefined : v,
                                                } as C.GlobalSettingsPatch)
                                            }
                                        />
                                    ) : (
                                        <div
                                            className="settings-segmented"
                                            role="group"
                                            aria-label={t(row.label)}
                                        >
                                            {(row.segs ?? []).map(([val, label, tag, hint]) => {
                                                const active = gs[row.key] === val;
                                                const danger = tag === "danger";
                                                return (
                                                    <button
                                                        key={String(val)}
                                                        type="button"
                                                        aria-pressed={active}
                                                        disabled={busy}
                                                        title={
                                                            danger
                                                                ? "Unattended full access without approval prompts"
                                                                : undefined
                                                        }
                                                        className={`settings-segmented-btn${row.tabular ? " tabular-nums" : ""}${active ? " settings-segmented-btn--active" : ""}${danger ? " settings-segmented-btn--danger" : ""}`}
                                                        onClick={() =>
                                                            p.onPatch({
                                                                [row.key]: val,
                                                            } as C.GlobalSettingsPatch)
                                                        }
                                                    >
                                                        {danger && <Ic.ShieldAlertIcon size={12} />}
                                                        <span>{t(label)}</span>
                                                        {tag === "hint" && hint && (
                                                            <span className="settings-segmented-hint">
                                                                {t(hint)}
                                                            </span>
                                                        )}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                </SecGroup>
            ))}
            <SecGroup id="global-appearance" title={t("Appearance")}>
                <div className="theme-choice-grid">
                    {(
                        [
                            ["dark", "Dark", "Machined obsidian surfaces"],
                            ["light", "Light", "Studio paper elevation"],
                        ] as const
                    ).map(([mode, title, desc]) => (
                        <button
                            key={mode}
                            type="button"
                            className={`theme-choice-card${p.theme === mode ? " theme-choice-card--active" : ""}`}
                            onClick={() => p.onChangeTheme(mode)}
                        >
                            <div
                                className={`theme-preview theme-preview--${mode}`}
                                aria-hidden="true"
                            >
                                <div className="theme-preview-rail" />
                                <div className="theme-preview-main">
                                    <span className="theme-preview-bar" />
                                    <span className="theme-preview-card" />
                                </div>
                            </div>
                            <div className="theme-choice-copy">
                                <div className="theme-choice-name">{t(title)}</div>
                                <div className="theme-choice-desc">{t(desc)}</div>
                            </div>
                        </button>
                    ))}
                </div>
            </SecGroup>
            <SecGroup id="global-shortcuts" title={t("Keyboard Shortcuts")}>
                <div className="shortcuts-table">
                    {SHORTCUTS.map(([keys, desc]) => (
                        <div key={keys} className="shortcut-row">
                            <span className="shortcut-desc">{t(desc)}</span>
                            <kbd className="kbd">{keys}</kbd>
                        </div>
                    ))}
                </div>
            </SecGroup>
        </div>
    );
}
