import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type { ApprovalDecision, ApprovalRecord } from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { formatJsonPayload } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    KeyIcon,
    RefreshIcon,
    ShieldAlertIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input } from "../ui/Input.js";

export interface ComposerBannerProps {
    connectionState: ConnectionState;
    connectionError?: string;
    pendingApprovals: readonly ApprovalRecord[];
    queuedFollowUps: readonly string[];
    onResolveApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
    onClearQueue: () => void;
}

function ApprovalBannerCard({
    approval,
    onResolve,
}: {
    approval: ApprovalRecord;
    onResolve: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}) {
    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState(false);

    const handleDecision = async (decision: ApprovalDecision): Promise<void> => {
        setBusy(true);
        try {
            await onResolve(approval.id, decision);
        } finally {
            setBusy(false);
        }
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
                    <span className="banner-summary-text">{approval.summary}</span>
                </div>

                <div className="banner-card-actions">
                    {payload.length > 0 ? (
                        <button
                            type="button"
                            className="banner-details-toggle"
                            aria-expanded={expanded}
                            onClick={() => setExpanded((prev) => !prev)}
                        >
                            {expanded ? (
                                <ChevronDownIcon size={12} />
                            ) : (
                                <ChevronRightIcon size={12} />
                            )}
                            <span>Details</span>
                        </button>
                    ) : null}
                    <Button
                        variant="success"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleDecision("approve")}
                    >
                        <CheckIcon size={12} />
                        <span>Approve</span>
                    </Button>
                    <Button
                        variant="warning"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleDecision("approve_session")}
                    >
                        <span>Approve Session</span>
                    </Button>
                    <Button
                        variant="danger"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleDecision("deny")}
                    >
                        <XIcon size={12} />
                        <span>Deny</span>
                    </Button>
                </div>
            </div>

            {expanded && payload.length > 0 ? (
                <pre className="payload-pre" dir="ltr" data-testid="approval-input-payload">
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
    onApplyToken,
    onClearToken,
    onClearQueue,
}: ComposerBannerProps) {
    const [tokenInput, setTokenInput] = useState("");

    const showConnectionWarning =
        connectionState === "reconnecting" ||
        connectionState === "disconnected" ||
        connectionState === "auth_failed";

    if (!showConnectionWarning && pendingApprovals.length === 0 && queuedFollowUps.length === 0) {
        return null;
    }

    const handleTokenSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const trimmed = tokenInput.trim();
        if (trimmed.length === 0) {
            return;
        }
        onApplyToken(trimmed);
        setTokenInput("");
    };

    return (
        <div className="banner-stack">
            {showConnectionWarning ? (
                <div
                    className="banner-card banner-card--warning"
                    role="status"
                    data-testid="connection-banner"
                >
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <span
                                className={`status-dot ${
                                    connectionState === "reconnecting"
                                        ? "status-dot--waiting"
                                        : "status-dot--failed"
                                }`}
                            />
                            <strong style={{ fontSize: 12.5 }}>
                                {connectionState === "auth_failed"
                                    ? "Authentication required"
                                    : connectionState === "reconnecting"
                                      ? "Reconnecting to daemon..."
                                      : "Disconnected from daemon"}
                            </strong>
                            {connectionError !== undefined ? (
                                <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                                    {connectionError}
                                </span>
                            ) : null}
                        </div>

                        {connectionState !== "auth_failed" ? (
                            <Button variant="secondary" size="xs" onClick={onResync}>
                                <RefreshIcon size={12} />
                                <span>Reconnect</span>
                            </Button>
                        ) : null}
                    </div>

                    {connectionState === "auth_failed" ? (
                        <form className="auth-token-form" onSubmit={handleTokenSubmit}>
                            <KeyIcon size={14} style={{ color: "var(--text-muted)" }} />
                            <Input
                                type="password"
                                size="sm"
                                aria-label="Daemon access token"
                                placeholder="Paste access token..."
                                value={tokenInput}
                                onChange={(event) => setTokenInput(event.target.value)}
                            />
                            <Button
                                variant="primary"
                                size="xs"
                                type="submit"
                                disabled={tokenInput.trim().length === 0}
                            >
                                Apply &amp; Reconnect
                            </Button>
                            <Button
                                variant="ghost"
                                size="xs"
                                type="button"
                                onClick={() => {
                                    setTokenInput("");
                                    onClearToken();
                                }}
                            >
                                Clear Token
                            </Button>
                        </form>
                    ) : null}
                </div>
            ) : null}

            {queuedFollowUps.length > 0 ? (
                <div className="banner-card">
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <Badge variant="neutral" size="xs">
                                Queued ({queuedFollowUps.length})
                            </Badge>
                            <span className="banner-summary-text">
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
