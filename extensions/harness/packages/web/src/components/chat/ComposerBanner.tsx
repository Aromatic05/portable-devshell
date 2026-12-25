import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import {
    suggestPermissionRule,
    type ApprovalDecision,
    type ApprovalRecord,
    type TurnRecord,
} from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type FormEvent,
    type KeyboardEvent,
} from "react";
import { formatJsonPayload } from "../../lib/format.js";
import "../../styles/composer.css";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    KeyIcon,
    MoreHorizontalIcon,
    PaperclipIcon,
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
    onSteerQueuedTurn?: (turnId: string, message: string) => void;
    onEditQueuedTurn?: (turnId: string, message: string) => void;
    onCancelQueuedTurn?: (turnId: string) => void;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
}

function getQueuedTurnAttachmentCount(turn: TurnRecord): number {
    const withAttachments = turn as TurnRecord & {
        readonly attachments?: readonly unknown[];
    };
    return Array.isArray(withAttachments.attachments) ? withAttachments.attachments.length : 0;
}

function ApprovalBannerCard({
    approval,
    onResolve,
}: {
    approval: ApprovalRecord;
    onResolve: (payload: ResolveApprovalPayload) => Promise<void>;
}) {
    const [expanded, setExpanded] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined);
    const menuWrapRef = useRef<HTMLDivElement | null>(null);
    const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
    const menuElRef = useRef<HTMLDivElement | null>(null);

    const updateMenuPosition = useCallback((): void => {
        const trigger = triggerBtnRef.current;
        if (trigger === null || typeof window === "undefined") {
            return;
        }
        const rect = trigger.getBoundingClientRect();
        const vw = window.innerWidth || 1024;
        const vh = window.innerHeight || 768;
        const margin = 8;
        const gap = 6;
        const menuWidth = menuElRef.current?.offsetWidth ?? 264;
        const menuHeight = menuElRef.current?.offsetHeight ?? 168;
        const left = Math.max(margin, Math.min(rect.right - menuWidth, vw - menuWidth - margin));
        const spaceAbove = rect.top - margin - gap;
        if (spaceAbove >= menuHeight || spaceAbove >= vh - rect.bottom) {
            setMenuStyle({
                position: "fixed",
                left,
                bottom: Math.max(margin, vh - rect.top + gap),
                right: "auto",
                top: "auto",
            });
        } else {
            setMenuStyle({
                position: "fixed",
                left,
                top: Math.min(vh - margin - menuHeight, rect.bottom + gap),
                right: "auto",
                bottom: "auto",
            });
        }
    }, []);

    useLayoutEffect(() => {
        if (!menuOpen) {
            setMenuStyle(undefined);
            return undefined;
        }
        updateMenuPosition();
        const rafId = window.requestAnimationFrame(updateMenuPosition);
        window.addEventListener("resize", updateMenuPosition);
        window.addEventListener("scroll", updateMenuPosition, true);
        return () => {
            window.cancelAnimationFrame(rafId);
            window.removeEventListener("resize", updateMenuPosition);
            window.removeEventListener("scroll", updateMenuPosition, true);
        };
    }, [menuOpen, updateMenuPosition]);

    useEffect(() => {
        if (!menuOpen) {
            return undefined;
        }
        const handleOutside = (event: PointerEvent): void => {
            const path = event.composedPath();
            if (menuWrapRef.current !== null && path.includes(menuWrapRef.current)) {
                return;
            }
            setMenuOpen(false);
        };
        const handleKey = (event: globalThis.KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                setMenuOpen(false);
            }
        };
        document.addEventListener("pointerdown", handleOutside, { capture: true });
        window.addEventListener("keydown", handleKey);
        return () => {
            document.removeEventListener("pointerdown", handleOutside, { capture: true });
            window.removeEventListener("keydown", handleKey);
        };
    }, [menuOpen]);

    const suggested =
        approval.suggestedRule ?? suggestPermissionRule(approval.toolName, approval.input);

    const handleDecision = async (decision: ApprovalDecision): Promise<void> => {
        setMenuOpen(false);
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
                        variant="danger"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleDecision("deny")}
                    >
                        <XIcon size={12} />
                        <span>Deny</span>
                    </Button>

                    <div ref={menuWrapRef} className="approval-more-wrap">
                        <button
                            ref={triggerBtnRef}
                            type="button"
                            className="approval-more-btn"
                            aria-label="More approval rules"
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            title="Persistent approval rules"
                            disabled={busy}
                            onClick={() => setMenuOpen((prev) => !prev)}
                        >
                            <MoreHorizontalIcon size={13} />
                        </button>

                        {menuOpen ? (
                            <div
                                ref={menuElRef}
                                className="approval-more-menu"
                                style={menuStyle}
                                role="menu"
                                aria-label="Persistent approval rules"
                                data-testid="approval-rules-menu"
                            >
                                {suggested.label.length > 0 ? (
                                    <div className="approval-more-rule-caption">
                                        Rule: {suggested.label}
                                    </div>
                                ) : null}
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="approval-more-item"
                                    disabled={busy}
                                    onClick={() => void handleDecision("approve_rule")}
                                >
                                    <span className="approval-more-item-title">
                                        Allow Similar (Session)
                                    </span>
                                    <span className="approval-more-item-hint">
                                        Auto-approve matching calls for the rest of this session
                                    </span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="approval-more-item approval-more-item--warning"
                                    disabled={busy}
                                    onClick={() => void handleDecision("approve_project_rule")}
                                >
                                    <span className="approval-more-item-title">
                                        Allow in Project
                                    </span>
                                    <span className="approval-more-item-hint">
                                        Project-wide rule persisted across future sessions in this
                                        project
                                    </span>
                                </button>
                            </div>
                        ) : null}
                    </div>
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
    onSteer,
    onEdit,
    onCancel,
}: {
    turn: TurnRecord;
    onSteer?: (turnId: string, message: string) => void;
    onEdit?: (turnId: string, message: string) => void;
    onCancel?: (turnId: string) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(turn.inputText);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    // Sync draft when turn.inputText updates externally while not editing
    useEffect(() => {
        if (!editing) {
            setDraft(turn.inputText);
        }
    }, [turn.inputText, editing]);

    // Auto-size multiline textarea while editing
    useEffect(() => {
        if (!editing) {
            return;
        }
        const el = textareaRef.current;
        if (el === null) {
            return;
        }
        el.style.height = "auto";
        el.style.height = `${Math.min(150, Math.max(36, el.scrollHeight))}px`;
    }, [editing, draft]);

    const commitEdit = (): void => {
        const trimmed = draft.trim();
        if (trimmed.length === 0) {
            return;
        }
        onEdit?.(turn.id, trimmed);
        setEditing(false);
    };

    const handleSave = (event: FormEvent): void => {
        event.preventDefault();
        commitEdit();
    };

    const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setDraft(turn.inputText);
            setEditing(false);
            return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            commitEdit();
        }
    };

    const attachmentCount = getQueuedTurnAttachmentCount(turn);

    if (editing) {
        return (
            <form className="queued-turn-edit queued-turn-edit--multiline" onSubmit={handleSave}>
                <textarea
                    ref={textareaRef}
                    className="queued-turn-textarea"
                    aria-label="Edit queued message"
                    value={draft}
                    autoFocus
                    rows={1}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleTextareaKeyDown}
                />
                <div className="queued-turn-edit-bar">
                    <span className="queued-turn-edit-hint">
                        Shift+Enter newline · ⌘/Ctrl+Enter save · Esc cancel
                    </span>
                    <div className="queued-turn-edit-actions">
                        <Button
                            variant="primary"
                            size="xs"
                            type="submit"
                            disabled={draft.trim().length === 0}
                        >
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
                    </div>
                </div>
            </form>
        );
    }

    return (
        <div className="queued-turn-row" data-testid="queued-turn-row">
            <div className="queued-turn-content">
                <span className="banner-summary-text">{turn.inputText}</span>
                {attachmentCount > 0 ? (
                    <span
                        className="queued-turn-att-pill"
                        title={`${attachmentCount} attached file${attachmentCount === 1 ? "" : "s"}`}
                    >
                        <PaperclipIcon size={10} />
                        <span className="tabular-nums">{attachmentCount}</span>
                    </span>
                ) : null}
            </div>
            <div className="queued-turn-actions">
                {onSteer !== undefined ? (
                    <Button
                        variant="secondary"
                        size="xs"
                        aria-label={`Send queued turn ${turn.id} now`}
                        title="Interrupt/steer active run with this message now"
                        onClick={() => onSteer(turn.id, turn.inputText)}
                    >
                        <ArrowUpIcon size={11} />
                        <span>Send now</span>
                    </Button>
                ) : null}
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
    onSteerQueuedTurn,
    onEditQueuedTurn,
    onCancelQueuedTurn,
    onResync,
    onApplyToken,
    onClearToken,
}: ComposerBannerProps) {
    const [tokenInput, setTokenInput] = useState("");
    const [approvalsExpanded, setApprovalsExpanded] = useState(false);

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

    const hasMultipleApprovals = pendingApprovals.length > 1;
    const visibleApprovals =
        hasMultipleApprovals && !approvalsExpanded
            ? pendingApprovals.slice(0, 1)
            : pendingApprovals;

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
                                onSteer={onSteerQueuedTurn}
                                onEdit={onEditQueuedTurn}
                                onCancel={onCancelQueuedTurn}
                            />
                        ))}
                    </div>
                </div>
            ) : null}

            {pendingApprovals.length > 0 ? (
                <div className="approval-stack-card">
                    {hasMultipleApprovals ? (
                        <div className="approval-stack-header" data-testid="approval-stack-header">
                            <div className="approval-stack-header-meta">
                                <ShieldAlertIcon
                                    size={14}
                                    style={{ color: "var(--accent-amber)", flexShrink: 0 }}
                                />
                                <span>{pendingApprovals.length} pending approvals</span>
                            </div>
                            <button
                                type="button"
                                className="approval-stack-toggle"
                                aria-expanded={approvalsExpanded}
                                onClick={() => setApprovalsExpanded((prev) => !prev)}
                            >
                                {approvalsExpanded ? (
                                    <>
                                        <ChevronDownIcon size={12} />
                                        <span>Collapse</span>
                                    </>
                                ) : (
                                    <>
                                        <ChevronRightIcon size={12} />
                                        <span>Show all ({pendingApprovals.length})</span>
                                    </>
                                )}
                            </button>
                        </div>
                    ) : null}

                    <div className={approvalsExpanded ? "approval-stack-list" : undefined}>
                        {visibleApprovals.map((approval) => (
                            <ApprovalBannerCard
                                key={approval.id}
                                approval={approval}
                                onResolve={onResolveApproval}
                            />
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
