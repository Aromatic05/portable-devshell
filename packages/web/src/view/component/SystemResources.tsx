import { Format, type OperationalOverviewSystem } from "@portable-devshell/shared";

export function SystemResources({
    system,
    uptimeSeconds,
}: {
    system: OperationalOverviewSystem | undefined;
    uptimeSeconds: number | undefined;
}) {
    return (
        <section aria-label="Controller resources" className="card resource-panel">
            <div className="resource-metrics">
                <ResourceMetric
                    label="CPU"
                    percent={system?.cpuPercent}
                    value={Format.percent(system?.cpuPercent)}
                    detail={system === undefined ? "Unavailable" : `${system.cpuCount} cores`}
                />
                <ResourceMetric
                    label="Memory"
                    percent={system?.memoryPercent}
                    value={Format.percent(system?.memoryPercent)}
                    detail={
                        system === undefined
                            ? "Unavailable"
                            : `${Format.bytes(system.memoryAvailableBytes)} free / ${Format.bytes(system.memoryTotalBytes)}`
                    }
                />
                <ResourceMetric
                    label="Disk"
                    percent={system?.diskPercent}
                    value={Format.percent(system?.diskPercent)}
                    detail={
                        system?.diskTotalBytes === undefined
                            ? "Unavailable"
                            : `${Format.bytes(system.diskAvailableBytes)} free / ${Format.bytes(system.diskTotalBytes)}`
                    }
                />
                <ResourceMetric
                    label="Load / uptime"
                    value={system?.load1m === undefined ? "Unavailable" : system.load1m.toFixed(2)}
                    detail={Format.duration(uptimeSeconds)}
                />
            </div>
        </section>
    );
}

function ResourceMetric({
    detail,
    label,
    percent,
    value,
}: {
    detail: string;
    label: string;
    percent?: number;
    value: string;
}) {
    const clamped =
        percent === undefined || !Number.isFinite(percent)
            ? undefined
            : Math.min(100, Math.max(0, percent));
    const tone =
        clamped === undefined
            ? "unknown"
            : clamped >= 90
              ? "danger"
              : clamped >= 75
                ? "warning"
                : "normal";
    return (
        <div className={`resource-metric tone-${tone}`}>
            <div className="resource-metric-header">
                <span>{label}</span>
                <strong>{value}</strong>
            </div>
            {clamped === undefined ? null : (
                <div className="resource-bar" aria-hidden="true">
                    <span style={{ width: `${clamped}%` }} />
                </div>
            )}
            <small>{detail}</small>
        </div>
    );
}
