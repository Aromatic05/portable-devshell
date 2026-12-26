import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import { suggestPermissionRule } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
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
import { useI18n } from "../../lib/i18n.js";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { Btn, Tag, useAsyncAction } from "../ui/Primitives.js";

export interface ResolveApprovalPayload {
    approvalId: string;
    decision: C.ApprovalDecision;
    rulePattern?: string;
    ruleLabel?: string;
}

export interface ComposerBannerProps {
    connectionState: ConnectionState;
    connectionError?: string;
    pendingApprovals: readonly C.ApprovalRecord[];
    queuedTurns: readonly C.TurnRecord[];
    onResolveApproval: (payload: ResolveApprovalPayload) => Promise<void>;
    onSteerQueuedTurn?: (turnId: string, message: string) => void;
    onEditQueuedTurn?: (turnId: string, message: string) => void;
    onCancelQueuedTurn?: (turnId: string) => void;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
}

const RULE_ITEMS: readonly [C.ApprovalDecision, string, string, boolean][] = [
    [
        "approve_rule",
        "Allow Similar (Session)",
        "Auto-approve matching calls for the rest of this session",
        false,
    ],
    [
        "approve_project_rule",
        "Allow in Project",
        "Project-wide rule persisted across future sessions in this project",
        true,
    ],
];

function ApprovalBannerCard({
    approval,
    onResolve,
}: {
    approval: C.ApprovalRecord;
    onResolve: (p: ResolveApprovalPayload) => Promise<void>;
}) {
    const { t } = useI18n();
    const [expanded, setExpanded] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const { busy, run } = useAsyncAction();
    const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>();
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const trigRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);

    const updatePos = useCallback(() => {
        const trigger = trigRef.current;
        if (!trigger || typeof window === "undefined") return;
        const r = trigger.getBoundingClientRect(),
            vw = window.innerWidth || 1024,
            vh = window.innerHeight || 768;
        const mw = menuRef.current?.offsetWidth ?? 264,
            mh = menuRef.current?.offsetHeight ?? 168;
        const left = Math.max(8, Math.min(r.right - mw, vw - mw - 8));
        const above = r.top - 14;
        setMenuStyle(
            above >= mh || above >= vh - r.bottom
                ? {
                      position: "fixed",
                      left,
                      bottom: Math.max(8, vh - r.top + 6),
                      right: "auto",
                      top: "auto",
                  }
                : {
                      position: "fixed",
                      left,
                      top: Math.min(vh - 8 - mh, r.bottom + 6),
                      right: "auto",
                      bottom: "auto",
                  },
        );
    }, []);

    useLayoutEffect(() => {
        if (!menuOpen) {
            setMenuStyle(undefined);
            return undefined;
        }
        updatePos();
        const raf = window.requestAnimationFrame(updatePos);
        window.addEventListener("resize", updatePos);
        window.addEventListener("scroll", updatePos, true);
        return () => {
            window.cancelAnimationFrame(raf);
            window.removeEventListener("resize", updatePos);
            window.removeEventListener("scroll", updatePos, true);
        };
    }, [menuOpen, updatePos]);

    useEffect(() => {
        if (!menuOpen) return undefined;
        const onOut = (e: PointerEvent) => {
            if (!wrapRef.current || !e.composedPath().includes(wrapRef.current)) setMenuOpen(false);
        };
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                setMenuOpen(false);
            }
        };
        document.addEventListener("pointerdown", onOut, { capture: true });
        window.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("pointerdown", onOut, { capture: true });
            window.removeEventListener("keydown", onKey);
        };
    }, [menuOpen]);

    const suggested =
        approval.suggestedRule ?? suggestPermissionRule(approval.toolName, approval.input);
    const payload = formatJsonPayload(approval.input);

    const decide = (decision: C.ApprovalDecision) => {
        setMenuOpen(false);
        void run(() =>
            onResolve({
                approvalId: approval.id,
                decision,
                ...(decision === "approve_rule" || decision === "approve_project_rule"
                    ? { rulePattern: suggested.pattern, ruleLabel: suggested.label }
                    : {}),
            }),
        );
    };

    return (
        <div className="banner-card banner-card--approval" data-testid="approval-banner">
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <Ic.ShieldAlertIcon
                        size={15}
                        style={{ color: "var(--accent-amber)", flexShrink: 0 }}
                    />
                    <span className="mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                        {approval.toolName}
                    </span>
                    <span className="banner-summary-text">{approval.summary}</span>
                </div>
                <div className="banner-card-actions">
                    {payload && (
                        <button
                            type="button"
                            className="banner-details-toggle"
                            aria-expanded={expanded}
                            onClick={() => setExpanded((p) => !p)}
                        >
                            <Ic.ChevronRightIcon
                                size={12}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
                            <span>{t("Details")}</span>
                        </button>
                    )}
                    <Btn
                        variant="success"
                        disabled={busy}
                        icon={<Ic.CheckIcon size={12} />}
                        onClick={() => decide("approve")}
                    >
                        {t("Approve")}
                    </Btn>
                    <Btn
                        variant="danger"
                        disabled={busy}
                        icon={<Ic.XIcon size={12} />}
                        onClick={() => decide("deny")}
                    >
                        {t("Deny")}
                    </Btn>
                    <div ref={wrapRef} className="approval-more-wrap">
                        <button
                            ref={trigRef}
                            type="button"
                            className="approval-more-btn"
                            aria-label={t("More approval rules")}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            title={t("Persistent approval rules")}
                            disabled={busy}
                            onClick={() => setMenuOpen((p) => !p)}
                        >
                            <Ic.MoreHorizontalIcon size={13} />
                        </button>
                        {menuOpen && (
                            <div
                                ref={menuRef}
                                className="approval-more-menu"
                                style={menuStyle}
                                role="menu"
                                aria-label={t("Persistent approval rules")}
                                data-testid="approval-rules-menu"
                            >
                                {suggested.label && (
                                    <div className="approval-more-rule-caption">
                                        {t("Rule: {label}", { label: suggested.label })}
                                    </div>
                                )}
                                {RULE_ITEMS.map(([dec, title, hint, warn]) => (
                                    <button
                                        key={dec}
                                        type="button"
                                        role="menuitem"
                                        className={`approval-more-item${warn ? " approval-more-item--warning" : ""}`}
                                        disabled={busy}
                                        onClick={() => decide(dec)}
                                    >
                                        <span className="approval-more-item-title">{t(title)}</span>
                                        <span className="approval-more-item-hint">{t(hint)}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            </div>
            {suggested.label && (
                <div className="banner-rule-hint">
                    {t("Rule: {label}", { label: suggested.label })}
                </div>
            )}
            {expanded && payload && (
                <pre className="payload-pre" dir="ltr" data-testid="approval-input-payload">
                    {payload}
                </pre>
            )}
        </div>
    );
}

function QueuedTurnRow({
    turn,
    onSteer,
    onEdit,
    onCancel,
}: {
    turn: C.TurnRecord;
    onSteer?: (id: string, m: string) => void;
    onEdit?: (id: string, m: string) => void;
    onCancel?: (id: string) => void;
}) {
    const { t } = useI18n();
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(turn.inputText);
    const taRef = useRef<HTMLTextAreaElement | null>(null);

    useEffect(() => {
        if (!editing) setDraft(turn.inputText);
    }, [turn.inputText, editing]);
    useEffect(() => {
        if (!editing || !taRef.current) return;
        taRef.current.style.height = "auto";
        taRef.current.style.height = `${Math.min(150, Math.max(36, taRef.current.scrollHeight))}px`;
    }, [editing, draft]);

    const commit = () => {
        const t = draft.trim();
        if (!t) return;
        onEdit?.(turn.id, t);
        setEditing(false);
    };
    const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setDraft(turn.inputText);
            setEditing(false);
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            commit();
        }
    };

    const attList = (turn as C.TurnRecord & { readonly attachments?: readonly unknown[] })
        .attachments;
    const attCount = Array.isArray(attList) ? attList.length : 0;

    if (editing)
        return (
            <form
                className="queued-turn-edit queued-turn-edit--multiline"
                onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    commit();
                }}
            >
                <textarea
                    ref={taRef}
                    className="queued-turn-textarea"
                    aria-label={t("Edit queued message")}
                    value={draft}
                    autoFocus
                    rows={1}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onKey}
                />
                <div className="queued-turn-edit-bar">
                    <span className="queued-turn-edit-hint">
                        {t("Shift+Enter newline · ⌘/Ctrl+Enter save · Esc cancel")}
                    </span>
                    <div className="queued-turn-edit-actions">
                        <Btn variant="primary" type="submit" disabled={!draft.trim()}>
                            {t("Save")}
                        </Btn>
                        <Btn
                            variant="ghost"
                            onClick={() => {
                                setDraft(turn.inputText);
                                setEditing(false);
                            }}
                        >
                            {t("Cancel")}
                        </Btn>
                    </div>
                </div>
            </form>
        );

    return (
        <div className="queued-turn-row" data-testid="queued-turn-row">
            <div className="queued-turn-content">
                <span className="banner-summary-text">{turn.inputText}</span>
                {attCount > 0 && (
                    <span
                        className="queued-turn-att-pill"
                        title={`${attCount} attached file${attCount === 1 ? "" : "s"}`}
                    >
                        <Ic.PaperclipIcon size={10} />
                        <span className="tabular-nums">{attCount}</span>
                    </span>
                )}
            </div>
            <div className="queued-turn-actions">
                {onSteer && (
                    <Btn
                        aria-label={`Send queued turn ${turn.id} now`}
                        title="Interrupt/steer active run with this message now"
                        icon={<Ic.ArrowUpIcon size={11} />}
                        onClick={() => onSteer(turn.id, turn.inputText)}
                    >
                        {t("Send now")}
                    </Btn>
                )}
                {onEdit && (
                    <Btn
                        variant="ghost"
                        aria-label={`Edit queued turn ${turn.id}`}
                        icon={<Ic.PencilIcon size={11} />}
                        onClick={() => {
                            setDraft(turn.inputText);
                            setEditing(true);
                        }}
                    >
                        {t("Edit")}
                    </Btn>
                )}
                {onCancel && (
                    <Btn
                        variant="ghost"
                        aria-label={`Cancel queued turn ${turn.id}`}
                        icon={<Ic.XIcon size={12} />}
                        onClick={() => onCancel(turn.id)}
                    >
                        {t("Cancel")}
                    </Btn>
                )}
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
    const { t } = useI18n();
    const [tokenInput, setTokenInput] = useState("");
    const [approvalsExpanded, setApprovalsExpanded] = useState(false);

    const showConn =
        connectionState === "reconnecting" ||
        connectionState === "disconnected" ||
        connectionState === "auth_failed";
    if (!showConn && !pendingApprovals.length && !queuedTurns.length) return null;

    const multi = pendingApprovals.length > 1;
    const vis = multi && !approvalsExpanded ? pendingApprovals.slice(0, 1) : pendingApprovals;

    return (
        <div className="banner-stack">
            {showConn && (
                <div
                    className="banner-card banner-card--warning"
                    role="status"
                    data-testid="connection-banner"
                >
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <span
                                className={`status-dot ${connectionState === "reconnecting" ? "status-dot--waiting" : "status-dot--failed"}`}
                            />
                            <strong style={{ fontSize: 12.5 }}>
                                {connectionState === "auth_failed"
                                    ? t("Authentication required")
                                    : connectionState === "reconnecting"
                                      ? t("Reconnecting to daemon...")
                                      : t("Disconnected from daemon")}
                            </strong>
                            {connectionError && (
                                <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                                    {connectionError}
                                </span>
                            )}
                        </div>
                        {connectionState !== "auth_failed" && (
                            <Btn icon={<Ic.RefreshIcon size={12} />} onClick={onResync}>
                                {t("Reconnect")}
                            </Btn>
                        )}
                    </div>
                    {connectionState === "auth_failed" && (
                        <form
                            className="auth-token-form"
                            onSubmit={(e: FormEvent) => {
                                e.preventDefault();
                                const t = tokenInput.trim();
                                if (t) {
                                    onApplyToken(t);
                                    setTokenInput("");
                                }
                            }}
                        >
                            <Ic.KeyIcon size={14} style={{ color: "var(--text-muted)" }} />
                            <Input
                                type="password"
                                size="sm"
                                aria-label={t("Daemon access token")}
                                placeholder={t("Paste access token...")}
                                value={tokenInput}
                                onChange={(e) => setTokenInput(e.target.value)}
                            />
                            <Btn variant="primary" type="submit" disabled={!tokenInput.trim()}>
                                {t("Apply & Reconnect")}
                            </Btn>
                            <Btn
                                variant="ghost"
                                onClick={() => {
                                    setTokenInput("");
                                    onClearToken();
                                }}
                            >
                                {t("Clear Token")}
                            </Btn>
                        </form>
                    )}
                </div>
            )}

            {queuedTurns.length > 0 && (
                <div className="banner-card" data-testid="queued-turns-banner">
                    <div className="banner-card-top">
                        <div className="banner-card-meta">
                            <Tag variant="blue">
                                {t("Queued ({count})", { count: queuedTurns.length })}
                            </Tag>
                        </div>
                    </div>
                    <div className="queued-turn-list">
                        {queuedTurns.map((t) => (
                            <QueuedTurnRow
                                key={t.id}
                                turn={t}
                                onSteer={onSteerQueuedTurn}
                                onEdit={onEditQueuedTurn}
                                onCancel={onCancelQueuedTurn}
                            />
                        ))}
                    </div>
                </div>
            )}

            {pendingApprovals.length > 0 && (
                <div className="approval-stack-card">
                    {multi && (
                        <div className="approval-stack-header" data-testid="approval-stack-header">
                            <div className="approval-stack-header-meta">
                                <Ic.ShieldAlertIcon
                                    size={14}
                                    style={{ color: "var(--accent-amber)", flexShrink: 0 }}
                                />
                                <span>
                                    {t("{count} pending approvals", {
                                        count: pendingApprovals.length,
                                    })}
                                </span>
                            </div>
                            <button
                                type="button"
                                className="approval-stack-toggle"
                                aria-expanded={approvalsExpanded}
                                onClick={() => setApprovalsExpanded((p) => !p)}
                            >
                                {approvalsExpanded ? (
                                    <>
                                        <Ic.ChevronDownIcon size={12} />
                                        <span>{t("Collapse")}</span>
                                    </>
                                ) : (
                                    <>
                                        <Ic.ChevronRightIcon size={12} />
                                        <span>
                                            {t("Show all ({count})", {
                                                count: pendingApprovals.length,
                                            })}
                                        </span>
                                    </>
                                )}
                            </button>
                        </div>
                    )}
                    <div className={approvalsExpanded ? "approval-stack-list" : undefined}>
                        {vis.map((a) => (
                            <ApprovalBannerCard
                                key={a.id}
                                approval={a}
                                onResolve={onResolveApproval}
                            />
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
