import { type ReactNode } from "react";

import type { OperationalOverviewSystem } from "@portable-devshell/shared";

import { formatBytes, formatDuration, formatPercent } from "../Presentation.js";
import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";
import { webRouteHref } from "../../app/Route.js";
import {
    overviewAlertRoute,
    overviewAlerts,
    overviewToolCalls,
} from "../ReadModel.js";
import { useNow } from "../Clock.js";
import { formatRelativeTime } from "./activity/audit/tool/Model.js";
import { ArrowUpRightIcon, ChevronRightIcon } from "../component/Icons.js";
import { MobilePairCard } from "../component/MobilePairCard.js";
import { ReverseLinkBadge } from "../component/ReverseLinkBadge.js";

export function Overview() {
    const domains = useWebDomains();
    const overviewState = useDomainSnapshot(domains.overview);
    const server = useDomainSnapshot(domains.server);
    const now = useNow(30_000);
    const overview = overviewState.overview;
    if (overviewState.status === "unsupported") {
        return (
            <section>
                <h2>Overview</h2>
                <p className="empty">This Control does not support the operational overview.</p>
                <p>Open <a href="#/instances">Instances</a> to inspect runtime status or <a href="#/audit">Audit</a> to review activity.</p>
            </section>
        );
    }
    if (overview === undefined) {
        const failure = overviewState.failure;
        const message =
            server.status === "offline"
                ? "Overview is unavailable while offline."
                : failure === undefined
                  ? "Loading operational overview…"
                  : `Overview could not be refreshed: ${failure.message}`;
        return (
            <section>
                <h2>Overview</h2>
                <p className={failure === undefined ? "empty" : "error"}>
                    {message}
                </p>
            </section>
        );
    }
    const currentAlerts = overviewAlerts(overview);
    return (
        <section>
            <h2>Overview</h2>
            <div className="metrics" aria-label="Operational summary">
                <Metric
                    className={`health-${overview.health}`}
                    label="Health"
                    value={overview.health}
                />
                <Metric
                    href="#/instances"
                    hrefLabel="open Instances"
                    label="Instances"
                    value={String(overview.counts.instancesTotal)}
                    detail={
                        <InstanceAttention
                            attention={overview.counts.instancesAttention}
                            critical={overview.counts.instancesCritical}
                        />
                    }
                />
                <Metric
                    href="#/audit"
                    hrefLabel="open Audit"
                    label="Pending approvals"
                    value={String(overview.counts.pendingApprovals)}
                />
            </div>
            <section
                className={
                    currentAlerts.length === 0
                        ? "overview-alerts-strip"
                        : "card overview-section-card overview-alerts-banner"
                }
            >
                <div className="overview-alerts-head">
                    <h3>Alerts</h3>
                    {currentAlerts.length === 0 ? (
                        <span className="overview-alerts-nominal">
                            No current alerts.
                        </span>
                    ) : (
                        <span className="overview-alerts-count">
                            {currentAlerts.length} active
                        </span>
                    )}
                </div>
                {currentAlerts.length === 0 ? null : (
                    <ul className="alerts">
                        {currentAlerts.map((alert) => (
                            <li className={alert.severity} key={alert.id}>
                                <a href={overviewAlertRoute(alert.kind)}>
                                    <strong>{alert.title}</strong>
                                    <span className="alert-detail">
                                        {alert.detail}
                                    </span>
                                </a>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
            <SystemResources
                system={overview.controller.system}
                uptimeSeconds={overview.controller.uptimeSeconds}
            />
            <div className="overview-grid">
                <section className="card overview-section-card">
                    <h3>
                        <a href="#/audit">Recent tool calls</a>
                    </h3>
                    {overviewToolCalls(overview).length === 0 ? (
                        <p className="empty">No recent activity.</p>
                    ) : (
                        <ol className="feed">
                            {overviewToolCalls(overview).map((activity) => {
                                const timestamp =
                                    activity.completedAt ?? activity.startedAt;
                                const tone =
                                    activity.status === "completed"
                                        ? "success"
                                        : activity.status === "failed" ||
                                            activity.status === "denied" ||
                                            activity.status === "cancelled"
                                          ? "failure"
                                          : "pending";
                                return (
                                    <li key={activity.callId}>
                                        <a
                                            className="overview-feed-link"
                                            href={webRouteHref({
                                                page: "audit",
                                                view: "call",
                                                instance: activity.instance,
                                                callId: activity.callId,
                                            })}
                                        >
                                            <span className="overview-feed-main">
                                                <time
                                                    dateTime={timestamp}
                                                    title={timestamp}
                                                >
                                                    {formatRelativeTime(
                                                        timestamp,
                                                        now,
                                                    )}
                                                </time>
                                                <span>
                                                    <strong>
                                                        {activity.instance}
                                                    </strong>{" "}
                                                    {activity.toolName}
                                                </span>
                                            </span>
                                            <span className={`result ${tone}`}>
                                                {activity.status}
                                            </span>
                                        </a>
                                    </li>
                                );
                            })}
                        </ol>
                    )}
                </section>
                <section className="card overview-section-card">
                    <h3>
                        <a href="#/instances">Instances</a>
                    </h3>
                    {overview.instances.length === 0 ? (
                        <p className="empty">
                            No instances in the operational overview.
                        </p>
                    ) : (
                        <ul className="summary-list">
                            {overview.instances.slice(0, 6).map((instance) => (
                                <li
                                    className="summary-list-row"
                                    key={instance.name}
                                >
                                    <div className="summary-list-body">
                                        <a
                                            className="stretched-link"
                                            href={webRouteHref({
                                                instance: instance.name,
                                                page: "instances",
                                            })}
                                        >
                                            <strong>{instance.name}</strong>
                                        </a>
                                        <span className="summary-list-meta">
                                            {instance.snapshot.status} ·{" "}
                                            {instance.snapshot.connectionState}
                                            <ReverseLinkBadge
                                                reverse={
                                                    instance.snapshot.reverse
                                                }
                                            />
                                            {instance.pendingApprovals > 0 ? (
                                                <span className="summary-pending-pill">
                                                    {instance.pendingApprovals}{" "}
                                                    pending
                                                </span>
                                            ) : null}
                                        </span>
                                    </div>
                                    <ChevronRightIcon size={16} />
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>
            <MobilePairCard />
        </section>
    );
}

function Metric({
    className,
    detail,
    href,
    hrefLabel = "open Audit",
    label,
    value,
}: {
    className?: string;
    detail?: ReactNode;
    href?: string;
    hrefLabel?: string;
    label: string;
    value: string;
}) {
    const content = (
        <>
            <span className="metric-card-label">
                <span>{label}</span>
                {href === undefined ? null : <ArrowUpRightIcon size={14} />}
            </span>
            <strong>{value}</strong>
            {detail}
        </>
    );
    const cardClass = className === undefined ? "card metric-card" : `card metric-card ${className}`;
    return href === undefined ? <div className={cardClass}>{content}</div> :
        <a className={`${cardClass} metric-card-interactive`} href={href} aria-label={`${label}: ${value}; ${hrefLabel}`}>{content}</a>;
}

function InstanceAttention({
    attention,
    critical,
}: {
    attention: number;
    critical: number;
}) {
    if (attention === 0 && critical === 0) return null;
    return (
        <small>
            {attention === 0 ? null : (
                <span className="tone-warning">{attention} attention</span>
            )}
            {attention === 0 || critical === 0 ? null : " · "}
            {critical === 0 ? null : (
                <span className="tone-danger">{critical} critical</span>
            )}
        </small>
    );
}

export function SystemResources({
    system,
    uptimeSeconds,
}: {
    system: OperationalOverviewSystem | undefined;
    uptimeSeconds: number | undefined;
}) {
    return (
        <section
            aria-label="Controller resources"
            className="card resource-panel"
        >
            <div className="resource-metrics">
                <ResourceMetric
                    label="CPU"
                    percent={system?.cpuPercent}
                    value={formatPercent(system?.cpuPercent)}
                    detail={
                        system === undefined
                            ? "Unavailable"
                            : `${system.cpuCount} cores`
                    }
                />
                <ResourceMetric
                    label="Memory"
                    percent={system?.memoryPercent}
                    value={formatPercent(system?.memoryPercent)}
                    detail={
                        system === undefined
                            ? "Unavailable"
                            : `${formatBytes(system.memoryAvailableBytes)} free / ${formatBytes(system.memoryTotalBytes)}`
                    }
                />
                <ResourceMetric
                    label="Disk"
                    percent={system?.diskPercent}
                    value={formatPercent(system?.diskPercent)}
                    detail={
                        system?.diskTotalBytes === undefined
                            ? "Unavailable"
                            : `${formatBytes(system.diskAvailableBytes)} free / ${formatBytes(system.diskTotalBytes)}`
                    }
                />
                <ResourceMetric
                    label="Load / uptime"
                    value={
                        system?.load1m === undefined
                            ? "Unavailable"
                            : system.load1m.toFixed(2)
                    }
                    detail={formatDuration(uptimeSeconds)}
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
            : Math.max(0, Math.min(100, percent));
    const toneClass =
        clamped === undefined
            ? ""
            : clamped >= 85
              ? " high"
              : clamped >= 70
                ? " warn"
                : "";
    return (
        <div className="resource-cell">
            <div className="resource-cell-top">
                <span className="resource-cell-label">{label}</span>
                <strong className="resource-cell-value">{value}</strong>
            </div>
            {clamped === undefined ? null : (
                <div aria-hidden="true" className="md-progress-track">
                    <div
                        className={`md-progress-bar${toneClass}`}
                        style={{ width: `${clamped}%` }}
                    />
                </div>
            )}
            <small className="resource-cell-detail">{detail}</small>
        </div>
    );
}
