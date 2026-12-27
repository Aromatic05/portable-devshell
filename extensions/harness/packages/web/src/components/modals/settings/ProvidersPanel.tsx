import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Btn, Dot, formatCheckedAgo } from "../../ui/Primitives.js";
import { Switch } from "../../ui/Switch.js";
import { ProviderEditor } from "./ProviderEditor.js";
import { ErrBox, SpinBtn } from "./SettingsLeftRail.js";

export function ProvidersPanel(p: {
    client: HarnessClient;
    onSafe: (pr: Promise<unknown>) => Promise<void>;
    drivers: readonly C.DriverStatusEntry[];
    selDrv?: C.DriverStatusEntry;
    creatingProv: boolean;
    pendingAction?: () => void;
    onAdd: () => void;
    onSelectDriver: (id: string) => void;
    onCancelCreate: () => void;
    onDirtyChange: (dirty: boolean) => void;
    onDismissPending: () => void;
    onConfirmPending: () => void;
}) {
    const { t } = useI18n();
    const { drivers, selDrv, creatingProv } = p;
    const [probingAll, setProbingAll] = useState(false);
    const [listErr, setListErr] = useState<string | undefined>();
    const [nowMs, setNowMs] = useState(() => Date.now());

    useEffect(() => {
        const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
        return () => window.clearInterval(id);
    }, []);

    const latestChecked = useMemo(
        () =>
            drivers.reduce<string | undefined>(
                (a, d) => (d.checkedAt && (!a || d.checkedAt > a) ? d.checkedAt : a),
                undefined,
            ),
        [drivers],
    );
    const checkedAgo = formatCheckedAgo(latestChecked, nowMs);

    return (
        <div className="settings-stack">
            <div className="providers-top-bar">
                <div className="providers-top-meta">
                    <span className="settings-subhead">
                        {t("Agent Providers ({count})", { count: drivers.length })}
                    </span>
                    {probingAll ? (
                        <span aria-live="polite">{t("Checking...")}</span>
                    ) : checkedAgo ? (
                        <span className="tabular-nums">{checkedAgo}</span>
                    ) : null}
                </div>
                <div className="providers-top-actions">
                    <SpinBtn
                        busy={probingAll}
                        label={t(probingAll ? "Refreshing..." : "Refresh all")}
                        onClick={() => {
                            setProbingAll(true);
                            void p
                                .onSafe(p.client.probeDrivers())
                                .then(() => setNowMs(Date.now()))
                                .finally(() => setProbingAll(false));
                        }}
                    />
                    <Btn icon={<Ic.PlusIcon size={12} />} onClick={p.onAdd}>
                        {t("Add")}
                    </Btn>
                </div>
            </div>
            <ErrBox error={listErr} />
            {p.pendingAction && (
                <div className="provider-dirty-banner" role="alert">
                    <span>{t("You have unsaved provider changes. Discard them and switch?")}</span>
                    <div className="provider-dirty-banner-actions">
                        <Btn variant="ghost" onClick={p.onDismissPending}>
                            {t("Stay")}
                        </Btn>
                        <Btn variant="danger" onClick={p.onConfirmPending}>
                            {t("Discard & Switch")}
                        </Btn>
                    </div>
                </div>
            )}
            <div className="providers-master-detail">
                <div className="providers-list-pane">
                    <div className="providers-list">
                        {drivers.map((entry) => {
                            const active = !creatingProv && entry.config.id === selDrv?.config.id;
                            const dot = !entry.config.enabled
                                ? "idle"
                                : !entry.available || entry.status === "error"
                                  ? "failed"
                                  : entry.status === "warning"
                                    ? "waiting"
                                    : "completed";
                            return (
                                <div
                                    key={entry.config.id}
                                    className={`provider-list-item${active ? " provider-list-item--active" : ""}`}
                                >
                                    <button
                                        type="button"
                                        className="provider-list-select"
                                        onClick={() => p.onSelectDriver(entry.config.id)}
                                    >
                                        <Ic.ProviderGlyph
                                            driver={entry.config.driver}
                                            hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                            accountTag={entry.config.accountTag}
                                            size={15}
                                        />
                                        <div className="provider-list-text">
                                            <span className="provider-list-name-row">
                                                <Dot status={dot} />
                                                <span className="provider-list-name">
                                                    {entry.config.name}
                                                </span>
                                            </span>
                                            <span className="provider-list-meta">
                                                {Fmt.formatDriverLabel(entry.config.driver)}
                                                {entry.version ? ` v${entry.version}` : ""}
                                                {entry.config.model
                                                    ? ` · ${entry.config.model}`
                                                    : ""}
                                            </span>
                                        </div>
                                    </button>
                                    <Switch
                                        checked={entry.config.enabled}
                                        ariaLabel={`Toggle ${entry.config.name}`}
                                        onChange={() => {
                                            setListErr(undefined);
                                            void p.client
                                                .upsertDriver({
                                                    ...entry.config,
                                                    enabled: !entry.config.enabled,
                                                })
                                                .catch((e: unknown) =>
                                                    setListErr(
                                                        e instanceof Error ? e.message : String(e),
                                                    ),
                                                );
                                        }}
                                    />
                                </div>
                            );
                        })}
                    </div>
                </div>
                <div className="providers-detail-pane">
                    {creatingProv || selDrv ? (
                        <ProviderEditor
                            key={creatingProv ? "__create__" : selDrv!.config.id}
                            client={p.client}
                            onSafe={p.onSafe}
                            entry={creatingProv ? undefined : selDrv}
                            creating={creatingProv}
                            canDelete={!creatingProv && drivers.length > 1}
                            onCancelCreate={p.onCancelCreate}
                            onDirtyChange={p.onDirtyChange}
                        />
                    ) : (
                        <div className="empty-panel-state">
                            <span>{t("No providers configured yet.")}</span>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
