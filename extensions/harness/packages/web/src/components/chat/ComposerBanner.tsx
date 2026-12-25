import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type { ApprovalDecision, ApprovalRecord } from "@portable-devshell/harness-contracts";
import { useState } from "react";
import { formatJsonPayload } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    RefreshIcon,
    ShieldAlertIcon,
    XIcon,
} from "../ui/Icons.js";

export interface ComposerBannerProps {
    connectionState: ConnectionState;
    connectionError?: string;
    pendingApprovals: readonly ApprovalRecord[];
    queuedFollowUps: readonly string[];
    onResolveApproval: (approvalId: string, decision: ApprovalDecision) => void;
    onResync: () => void;
    onClearQueue: () => void;
}

function ApprovalBannerCard({
    approval,
    onResolve,
}: {
    approval: ApprovalRecord;
    onResolve: (approvalId: string, decision: ApprovalDecision) => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState(false);

    const handleDecision = (decision: ApprovalDecision): void => {
        setBusy(true);
        onResolve(approval.id, decision);
    };

    const payload = formatJsonPayload(approval.input);

    return (
        <div className="banner-card banner-card--approval" data-testid="approval-banner">
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <ShieldAlertIcon size={15} style={{ color: "var(--accent-amber)" }} />
                    <span className="mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                        {approval.toolName}
                    </span>
                    <Badge
                        variant={approval.source === "bridge" ? "violet" : "amber"}
                        size="xs"
                        mono
                    >
                        {approval.source}
                    </Badge>
                    <Badge variant="neutral" size="xs" mono dir="ltr">
                        {approval.threadPath}
                    </Badge>
                </div>

                <div className="banner-card-actions">
                    <Button
                        variant="success"
                        size="xs"
                        disabled={busy}
                        onClick={() => handleDecision("approve")}
                    >
                        <CheckIcon size={12} />
                        <span>Approve</span>
                    </Button>
                    <Button
                        variant="warning"
                        size="xs"
                        disabled={busy}
                        onClick={() => handleDecision("approve_session")}
                    >
                        <span>Approve Session</span>
                    </Button>
                    <Button
                        variant="danger"
                        size="xs"
                        disabled={busy}
                        onClick={() => handleDecision("deny")}
                    >
                        <XIcon size={12} />
                        <span>Deny</span>
                    </Button>
                </div>
            </div>

            <div
                style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                }}
            >
                <span style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                    {approval.summary}
                </span>
                {payload.length > 0 ? (
                    <Button variant="ghost" size="xs" onClick={() => setExpanded((prev) => !prev)}>
                        {expanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                        <span>{expanded ? "Hide input" : "Inspect input"}</span>
                    </Button>
                ) : null}
            </div>

            {expanded && payload.length > 0 ? (
                <pre className="payload-pre" dir="ltr">
                    {payload}
                </pre>
            ) : null}
        </div>
    );
}

export function ComposerBanner({
    connectionState,
    connectionError,
    pendingApprovals,
    queuedFollowUps,
    onResolveApproval,
    onResync,
    onClearQueue,
}: ComposerBannerProps) {
    const showConnectionWarning =
        connectionState === "reconnecting" ||
        connectionState === "disconnected" ||
        connectionState === "auth_failed";

    if (!showConnectionWarning && pendingApprovals.length === 0 && queuedFollowUps.length === 0) {
        return null;
    }

    return (
        <div className="banner-stack">
            {showConnectionWarning ? (
                <div className="banner-card banner-card--warning" role="status">
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <span className="status-dot status-dot--failed" />
                            <strong style={{ fontSize: 12.5 }}>
                                {connectionState === "auth_failed"
                                    ? "Authentication required for Harness Daemon"
                                    : connectionState === "reconnecting"
                                      ? "Reconnecting to Harness Daemon..."
                                      : "Offline — waiting for Harness Daemon"}
                            </strong>
                            {connectionError !== undefined ? (
                                <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                                    {connectionError}
                                </span>
                            ) : null}
                        </div>
                        <Button variant="secondary" size="xs" onClick={onResync}>
                            <RefreshIcon size={12} />
                            <span>Reconnect</span>
                        </Button>
                    </div>
                </div>
            ) : null}

            {queuedFollowUps.length > 0 ? (
                <div className="banner-card">
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <Badge variant="blue" size="xs">
                                Queued ({queuedFollowUps.length})
                            </Badge>
                            <span
                                style={{
                                    fontSize: 12,
                                    color: "var(--text-secondary)",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                }}
                            >
                                {queuedFollowUps[queuedFollowUps.length - 1]}
                            </span>
                        </div>
                        <Button variant="ghost" size="xs" onClick={onClearQueue}>
                            Clear
                        </Button>
                    </div>
                </div>
            ) : null}

            {pendingApprovals.map((approval) => (
                <ApprovalBannerCard
                    key={approval.id}
                    approval={approval}
                    onResolve={onResolveApproval}
                />
            ))}
        </div>
    );
}
