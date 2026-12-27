import type { HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Btn, Dot, Tag } from "../../ui/Primitives.js";
import { SecGroup } from "./SettingsLeftRail.js";

export function EnvironmentsPanel(p: {
    state: HarnessClientState;
    onProbe: () => void;
    onResync: () => void;
}) {
    const { t } = useI18n();
    const { connectionState, connectionError, eventLogId, shellSeq, controlConnected, instances } =
        p.state;
    const connDot =
        connectionState === "connected"
            ? "completed"
            : connectionState === "reconnecting" || connectionState === "connecting"
              ? "waiting"
              : "failed";
    return (
        <div className="settings-stack">
            <SecGroup id="global-connection" title={t("Connection Supervisor")}>
                <div className="settings-card">
                    <div className="settings-card-row">
                        <div className="settings-card-left">
                            <Dot status={connDot} />
                            <span className="settings-card-name">
                                {t("DevShell /rpc Transport")}
                            </span>
                            <Tag variant={connectionState === "connected" ? "emerald" : "amber"}>
                                {connectionState}
                            </Tag>
                        </div>
                        <div className="settings-card-actions">
                            <Btn onClick={p.onProbe}>{t("Probe")}</Btn>
                            <Btn icon={<Ic.RefreshIcon size={12} />} onClick={p.onResync}>
                                {t(connectionState === "connected" ? "Resync" : "Reconnect")}
                            </Btn>
                        </div>
                    </div>
                    <div className="settings-muted mono tabular-nums" dir="ltr">
                        log: {eventLogId ?? "—"} · seq: {shellSeq}
                        {connectionError ? ` · ${connectionError}` : ""}
                    </div>
                </div>
            </SecGroup>
            <SecGroup id="global-ipc" title={t("Control Local IPC Bridge")}>
                <div className="settings-card">
                    <div className="settings-card-row">
                        <span className="settings-card-name">{t("DevShell Control Daemon")}</span>
                        <Tag variant={controlConnected ? "emerald" : "amber"}>
                            {t(controlConnected ? "Connected" : "Standalone")}
                        </Tag>
                    </div>
                </div>
            </SecGroup>
            <SecGroup id="global-instances" title={t("DevShell Instances")}>
                {!instances.length ? (
                    <div className="settings-card settings-muted">
                        {t("No worker instances reported.")}
                    </div>
                ) : (
                    <div className="settings-list">
                        {instances.map((inst) => (
                            <div key={inst.name} className="settings-card">
                                <div className="settings-card-row">
                                    <div className="settings-card-left">
                                        <Dot status={inst.ready ? "completed" : "failed"} />
                                        <span className="settings-card-name mono" dir="ltr">
                                            {inst.name}
                                        </span>
                                        {inst.kind && <Tag mono>{inst.kind}</Tag>}
                                    </div>
                                    <Tag variant={inst.ready ? "emerald" : "rose"}>
                                        {t(inst.ready ? "Ready" : "Offline")}
                                    </Tag>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </SecGroup>
        </div>
    );
}
