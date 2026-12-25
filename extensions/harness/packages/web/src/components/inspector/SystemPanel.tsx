import type {
    ChannelAdapterStatus,
    DriverCapabilities,
    DriverStatusEntry,
    InstanceStatusEntry,
} from "@portable-devshell/harness-contracts";
import { formatDriverLabel, getDriverBadgeVariant } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { CpuIcon, ServerIcon } from "../ui/Icons.js";

export interface SystemPanelProps {
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    channels: readonly ChannelAdapterStatus[];
    controlConnected: boolean;
}

const CAPABILITY_LABELS: ReadonlyArray<{ key: keyof DriverCapabilities; label: string }> = [
    { key: "streaming", label: "Stream" },
    { key: "thinking", label: "Thinking" },
    { key: "resume", label: "Resume" },
    { key: "steer", label: "Steer" },
    { key: "fork", label: "Fork" },
    { key: "rollbackConversation", label: "Rollback" },
    { key: "approvalInterception", label: "Approvals" },
    { key: "mcpInjection", label: "MCP Bridge" },
    { key: "disableBuiltinTools", label: "Strict Sandbox" },
];

export function SystemPanel({ drivers, instances, channels, controlConnected }: SystemPanelProps) {
    return (
        <>
            <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="panel-card-header">
                    <h3 className="panel-section-title">Engine Drivers Capability Matrix</h3>
                    <CpuIcon size={13} style={{ color: "var(--text-muted)" }} />
                </div>

                {drivers.length === 0 ? (
                    <div
                        className="panel-card"
                        style={{ color: "var(--text-muted)", fontSize: 12 }}
                    >
                        No driver instances configured.
                    </div>
                ) : (
                    drivers.map((entry) => (
                        <div key={entry.config.id} className="panel-card">
                            <div className="panel-card-header">
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <span
                                        className={`status-dot ${entry.available ? "status-dot--completed" : "status-dot--failed"}`}
                                    />
                                    <strong style={{ fontSize: 12.5 }}>{entry.config.name}</strong>
                                    <Badge
                                        variant={getDriverBadgeVariant(entry.config.driver)}
                                        size="xs"
                                    >
                                        {formatDriverLabel(entry.config.driver)}
                                    </Badge>
                                </div>
                                <Badge variant={entry.available ? "emerald" : "rose"} size="xs">
                                    {entry.available ? "Available" : "Unavailable"}
                                </Badge>
                            </div>

                            {entry.config.model !== undefined || entry.detail !== undefined ? (
                                <div
                                    className="mono"
                                    dir="ltr"
                                    style={{ fontSize: 11, color: "var(--text-secondary)" }}
                                >
                                    {[entry.config.model, entry.detail]
                                        .filter((part): part is string => Boolean(part))
                                        .join(" · ")}
                                </div>
                            ) : null}

                            <div className="cap-grid">
                                {CAPABILITY_LABELS.map((cap) => {
                                    const supported = entry.capabilities[cap.key];
                                    return (
                                        <Badge
                                            key={cap.key}
                                            variant={supported ? "blue" : "neutral"}
                                            size="xs"
                                            style={{ opacity: supported ? 1 : 0.45 }}
                                        >
                                            {supported ? "✓" : "–"} {cap.label}
                                        </Badge>
                                    );
                                })}
                            </div>
                        </div>
                    ))
                )}
            </section>

            <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="panel-card-header">
                    <h3 className="panel-section-title">DevShell Instances &amp; Control IPC</h3>
                    <ServerIcon size={13} style={{ color: "var(--text-muted)" }} />
                </div>

                <div className="panel-card">
                    <div className="panel-card-header">
                        <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                            Control Local IPC Bridge
                        </span>
                        <Badge variant={controlConnected ? "emerald" : "amber"} size="xs">
                            {controlConnected ? "Connected" : "Standalone"}
                        </Badge>
                    </div>
                </div>

                {instances.length === 0 ? (
                    <div
                        className="panel-card"
                        style={{ color: "var(--text-muted)", fontSize: 12 }}
                    >
                        No remote or local worker instances reported.
                    </div>
                ) : (
                    instances.map((inst) => (
                        <div key={inst.name} className="panel-card">
                            <div className="panel-card-header">
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <span
                                        className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                                    />
                                    <span className="mono" dir="ltr" style={{ fontWeight: 600 }}>
                                        {inst.name}
                                    </span>
                                    {inst.kind !== undefined ? (
                                        <Badge variant="neutral" size="xs" mono>
                                            {inst.kind}
                                        </Badge>
                                    ) : null}
                                </div>
                                <Badge variant={inst.ready ? "emerald" : "rose"} size="xs">
                                    {inst.ready ? "Ready" : "Offline"}
                                </Badge>
                            </div>
                        </div>
                    ))
                )}
            </section>

            <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <h3 className="panel-section-title">Bot &amp; Automation Channels</h3>
                {channels.length === 0 ? (
                    <div
                        className="panel-card"
                        style={{ color: "var(--text-muted)", fontSize: 12 }}
                    >
                        No IM or webhook channels configured.
                    </div>
                ) : (
                    channels.map((ch) => (
                        <div key={ch.id} className="panel-card">
                            <div className="panel-card-header">
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <span
                                        className={`status-dot ${ch.connected ? "status-dot--completed" : "status-dot--idle"}`}
                                    />
                                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                                        {ch.name}
                                    </span>
                                    <Badge variant="violet" size="xs" mono>
                                        {ch.kind}
                                    </Badge>
                                </div>
                                <Badge variant={ch.connected ? "emerald" : "neutral"} size="xs">
                                    {ch.connected ? "Online" : "Idle"}
                                </Badge>
                            </div>
                            {ch.detail !== undefined ? (
                                <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                                    {ch.detail}
                                </div>
                            ) : null}
                        </div>
                    ))
                )}
            </section>
        </>
    );
}
