import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import {
    suggestPermissionRule,
    type ApprovalDecision,
    type ApprovalRecord,
    type TurnRecord,
} from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { formatJsonPayload } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    CheckIcon,
    ChevronRightIcon,
    KeyIcon,
    PencilIcon,
    RefreshIcon,
    ShieldAlertIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input } from "../ui/Input.js";

export interface ResolveApprovalPayload {
    approvalId: string;
    decision: ApprovalDecision;
    rulePattern?: string;
    ruleLabel?: string;
}

export interface ComposerBannerProps {
    connectionState: ConnectionState;
    connectionError?: string;
    pendingApprovals: readonly ApprovalRecord[];
    queuedTurns: readonly TurnRecord[];
    onResolveApproval: (payload: ResolveApprovalPayload) => Promise<void>;
    onEditQueuedTurn?: (turnId: string, message: string) => void;
    onCancelQueuedTurn?: (turnId: string) => void;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
}

function ApprovalBannerCard({
    approval,
    onResolve,
}: {
    approval: ApprovalRecord;
    onResolve: (payload: ResolveApprovalPayload) => Promise<void>;
}) {
    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState(false);

    const suggested =
        approval.suggestedRule ?? suggestPermissionRule(approval.toolName, approval.input);

    const handleDecision = async (decision: ApprovalDecision): Promise<void> => {
        setBusy(true);
        try {
            await onResolve({
                approvalId: approval.id,
                decision,
                ...(decision === "approve_rule" || decision === "approve_project_rule"
                    ? {
                          rulePattern: suggested.pattern,
                          ruleLabel: suggested.label,
                      }
                    : {}),
            });
        } finally {
            setBusy(false);
        }
    };

    const payload = formatJsonPayload(approval.input);

    return (
        <div className="banner-card banner-card--approval" data-testid="approval-banner">
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <ShieldAlertIcon
                        size={15}
                        style={{ color: "var(--accent-amber)", flexShrink: 0 }}
                    />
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
                            <ChevronRightIcon
                                size={12}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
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
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        title={suggested.label}
                        onClick={() => void handleDecision("approve_rule")}
                    >
                        <span>Allow Similar</span>
                    </Button>
                    <Button
                        variant="warning"
                        size="xs"
                        disabled={busy}
                        title={`Persist rule in project: ${suggested.label}`}
                        onClick={() => void handleDecision("approve_project_rule")}
                    >
                        <span>Allow in Project</span>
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

            {suggested.label.length > 0 ? (
                <div className="banner-rule-hint">Rule: {suggested.label}</div>
            ) : null}

            {expanded && payload.length > 0 ? (
                <pre className="payload-pre" dir="ltr" data-testid="approval-input-payload">
                    {payload}
                </pre>
            ) : null}
        </div>
    );
}

function QueuedTurnRow({
    turn,
    onEdit,
    onCancel,
}: {
    turn: TurnRecord;
    onEdit?: (turnId: string, message: string) => void;
    onCancel?: (turnId: string) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(turn.inputText);

    const handleSave = (event: FormEvent): void => {
        event.preventDefault();
        const trimmed = draft.trim();
        if (trimmed.length === 0) {
            return;
        }
        onEdit?.(turn.id, trimmed);
        setEditing(false);
    };

    if (editing) {
        return (
            <form className="queued-turn-edit" onSubmit={handleSave}>
                <Input
                    size="sm"
                    aria-label="Edit queued message"
                    value={draft}
                    autoFocus
                    onChange={(event) => setDraft(event.target.value)}
                />
                <Button variant="primary" size="xs" type="submit">
                    Save
                </Button>
                <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    onClick={() => {
                        setDraft(turn.inputText);
                        setEditing(false);
                    }}
                >
                    Cancel
                </Button>
            </form>
        );
    }

    return (
        <div className="queued-turn-row" data-testid="queued-turn-row">
            <span className="banner-summary-text">{turn.inputText}</span>
            <div className="queued-turn-actions">
                {onEdit !== undefined ? (
                    <Button
                        variant="ghost"
                        size="xs"
                        aria-label={`Edit queued turn ${turn.id}`}
                        onClick={() => {
                            setDraft(turn.inputText);
                            setEditing(true);
                        }}
                    >
                        <PencilIcon size={11} />
                        <span>Edit</span>
                    </Button>
                ) : null}
                {onCancel !== undefined ? (
                    <Button
                        variant="ghost"
                        size="xs"
                        aria-label={`Cancel queued turn ${turn.id}`}
                        onClick={() => onCancel(turn.id)}
                    >
                        <XIcon size={12} />
                        <span>Cancel</span>
                    </Button>
                ) : null}
            </div>
        </div>
    );
}

export function ComposerBanner({
    connectionState,
    connectionError,
    pendingApprovals,
    queuedTurns,
    onResolveApproval,
    onEditQueuedTurn,
    onCancelQueuedTurn,
    onResync,
    onApplyToken,
    onClearToken,
}: ComposerBannerProps) {
    const [tokenInput, setTokenInput] = useState("");

    const showConnectionWarning =
        connectionState === "reconnecting" ||
        connectionState === "disconnected" ||
        connectionState === "auth_failed";

    if (!showConnectionWarning && pendingApprovals.length === 0 && queuedTurns.length === 0) {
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

            {queuedTurns.length > 0 ? (
                <div className="banner-card" data-testid="queued-turns-banner">
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <Badge variant="blue" size="xs">
                                Queued ({queuedTurns.length})
                            </Badge>
                        </div>
                    </div>
                    <div className="queued-turn-list">
                        {queuedTurns.map((turn) => (
                            <QueuedTurnRow
                                key={turn.id}
                                turn={turn}
                                onEdit={onEditQueuedTurn}
                                onCancel={onCancelQueuedTurn}
                            />
                        ))}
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
