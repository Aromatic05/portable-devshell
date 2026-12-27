import type * as C from "@portable-devshell/harness-contracts";
import { lazy, memo, Suspense, useEffect, useState, type ReactNode } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import "../../../styles/transcript.css";
import type { BadgeVariant } from "../../ui/Badge.js";
import * as Ic from "../../ui/Icons.js";
import { Btn, Tag, useCopyFeedback } from "../../ui/Primitives.js";
import { HandoffRoute } from "../HandoffInlineBar.js";
import { MarkdownView } from "../MarkdownView.js";
import { SemanticToolCallView } from "./SemanticToolCallView.js";
import {
    AGENT_EVENT_LABELS,
    APPROVAL_OUTCOME_LABELS,
    ASSISTANT_COLLAPSE,
    exceedsCollapseThreshold,
    HANDOFF_REASON_LABELS,
    NOTICE_LEVEL_LABELS,
    USER_COLLAPSE,
} from "./ToolFormatters.js";
import { DiffStats, ReasoningRowView } from "./ToolRow.js";

const LazyUiRenderView = lazy(() =>
    import("../UiRenderView.js").then((m) => ({ default: m.UiRenderView })),
);

export interface StepItemViewProps {
    item: C.StepItem;
    turn?: C.TurnRecord;
    drivers?: readonly C.DriverStatusEntry[];
    showTurnFooter?: boolean;
    isLatestAssistant?: boolean;
    canRollback?: boolean;
    hasWorktree?: boolean;
    highlighted?: boolean;
    timestampFormat?: C.TimestampFormatMode;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onRollbackTurn?: (turnId: string) => void;
    onForkFromTurn?: (turnId: string) => void;
    onEditFromTurn?: (turnId: string, text: string, restoreFiles: boolean) => void;
    onSendPrompt?: (prompt: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

function CollapsibleMessage(p: {
    kind: "user" | "assistant";
    canCollapse: boolean;
    collapsed: boolean;
    expandLabel: string;
    collapseLabel: string;
    onToggle: () => void;
    children: ReactNode;
}) {
    if (!p.canCollapse) return <>{p.children}</>;
    return (
        <>
            <div
                className={`step-msg-collapsible step-msg-collapsible--${p.kind}${p.collapsed ? " step-msg-collapsible--collapsed" : ""}`}
                data-collapsed={p.collapsed ? "true" : undefined}
            >
                {p.children}
                {p.collapsed && (
                    <div className={`step-msg-fade step-msg-fade--${p.kind}`} aria-hidden="true" />
                )}
            </div>
            <button
                type="button"
                className="step-msg-collapse-toggle"
                data-testid="message-collapse-toggle"
                aria-expanded={!p.collapsed}
                onClick={p.onToggle}
            >
                {p.collapsed ? p.expandLabel : p.collapseLabel}
            </button>
        </>
    );
}

export const StepItemView = memo(function StepItemView(p: StepItemViewProps) {
    const { t } = useI18n();
    const {
        item,
        turn,
        showTurnFooter = false,
        isLatestAssistant = false,
        canRollback = false,
        hasWorktree = false,
        highlighted = false,
        timestampFormat = "locale",
    } = p;
    const { copied: copiedMd, copy: copyMd } = useCopyFeedback();
    const [editMenuOpen, setEditMenuOpen] = useState(false);
    const [confirmRollback, setConfirmRollback] = useState(false);
    const [msgExpanded, setMsgExpanded] = useState(false);
    const [handoffExpanded, setHandoffExpanded] = useState(false);

    useEffect(() => {
        if (highlighted) setMsgExpanded(true);
    }, [highlighted]);
    useEffect(() => {
        setConfirmRollback(false);
    }, [turn?.id, item.id, canRollback]);
    const hl = highlighted ? " step-item--highlighted" : "";

    switch (item.kind) {
        case "user_message": {
            const canCollapse = exceedsCollapseThreshold(item.text, USER_COLLAPSE);
            const editResend = (restore: boolean) => {
                setEditMenuOpen(false);
                p.onEditFromTurn?.(item.turnId, item.text, restore);
            };
            return (
                <div className={`step-user${hl}`} data-item-id={item.id} dir="auto">
                    <div className="step-user-bubble">
                        <CollapsibleMessage
                            kind="user"
                            canCollapse={canCollapse}
                            collapsed={canCollapse && !msgExpanded && !highlighted}
                            expandLabel={t("Show more")}
                            collapseLabel={t("Show less")}
                            onToggle={() => setMsgExpanded((x) => !x)}
                        >
                            <div className="step-user-text">{item.text}</div>
                        </CollapsibleMessage>
                        {item.attachments && item.attachments.length > 0 && (
                            <div className="step-user-attachments">
                                {item.attachments.map((a, i) => (
                                    <Tag key={`${a.name}-${i}`} mono>
                                        {a.name}
                                    </Tag>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className="step-user-footer">
                        {p.onEditFromTurn && (
                            <button
                                type="button"
                                className="step-user-edit-btn"
                                data-testid="user-edit-from-here-btn"
                                aria-label={t("Edit from here")}
                                title={t("Edit from here")}
                                aria-expanded={editMenuOpen}
                                onClick={() => setEditMenuOpen((x) => !x)}
                            >
                                <Ic.PencilIcon size={13} />
                            </button>
                        )}
                        <div className="step-user-meta tabular-nums">
                            {Fmt.formatTimestamp(item.createdAt, timestampFormat)}
                        </div>
                    </div>
                    {editMenuOpen && p.onEditFromTurn && (
                        <div className="step-edit-choice" data-testid="edit-from-here-popover">
                            <span className="step-edit-choice-label">
                                {t("Edit & resend from here:")}
                            </span>
                            <div className="step-edit-choice-actions">
                                <Btn size="xs" onClick={() => editResend(false)}>
                                    {t("Keep files (conversation only)")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    disabled={!hasWorktree}
                                    title={t(
                                        hasWorktree
                                            ? "Restore worktree files to this turn checkpoint and resend"
                                            : "Restore files is only available in isolated Git worktree threads",
                                    )}
                                    onClick={() => editResend(true)}
                                >
                                    {t("Restore files too")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => setEditMenuOpen(false)}
                                >
                                    {t("Cancel")}
                                </Btn>
                            </div>
                        </div>
                    )}
                </div>
            );
        }

        case "ui_render":
            return (
                <Suspense fallback={null}>
                    <LazyUiRenderView
                        item={item}
                        highlighted={highlighted}
                        onSendPrompt={p.onSendPrompt}
                        onOpenFile={p.onOpenFile}
                        onRunCommand={p.onRunCommand}
                    />
                </Suspense>
            );

        case "assistant_message": {
            const streaming = item.streaming === true;
            const time = Fmt.formatTimestamp(item.createdAt, timestampFormat);
            const showRestore = Boolean(showTurnFooter && turn?.checkpointRef && p.onRollbackTurn);
            const usage = !streaming && showTurnFooter ? turn?.tokenUsage : undefined;
            const durMs = turn?.finishedAt
                ? Math.max(0, Date.parse(turn.finishedAt) - Date.parse(turn.startedAt))
                : undefined;
            const validDur = durMs && !Number.isNaN(durMs) ? durMs : undefined;
            const cachePct = usage
                ? Fmt.computeCacheHitPct(usage.inputTokens, usage.cachedTokens)
                : undefined;
            const tps =
                usage && usage.outputTokens > 0 && validDur && validDur > 200
                    ? Math.round(usage.outputTokens / (validDur / 1000))
                    : undefined;
            const canCollapse =
                !streaming &&
                !isLatestAssistant &&
                exceedsCollapseThreshold(item.text, ASSISTANT_COLLAPSE);

            return (
                <div
                    className={`step-assistant${hl}`}
                    data-item-id={item.id}
                    data-streaming={streaming ? "true" : undefined}
                >
                    <CollapsibleMessage
                        kind="assistant"
                        canCollapse={canCollapse}
                        collapsed={canCollapse && !msgExpanded && !highlighted}
                        expandLabel={t("Show full response")}
                        collapseLabel={t("Collapse")}
                        onToggle={() => setMsgExpanded((x) => !x)}
                    >
                        <MarkdownView
                            text={item.text}
                            streaming={streaming}
                            onOpenFile={p.onOpenFile}
                            onRunCommand={p.onRunCommand}
                        />
                    </CollapsibleMessage>
                    {streaming && <span className="streaming-cursor" aria-label="Streaming" />}
                    {(!streaming || showRestore) && (
                        <div className="step-assistant-footer">
                            <div
                                className={`step-assistant-actions${copiedMd || showRestore ? " step-assistant-actions--visible" : ""}`}
                            >
                                {!streaming && item.text && (
                                    <button
                                        type="button"
                                        className={`step-assistant-action-btn${copiedMd ? " step-assistant-action-btn--copied" : ""}`}
                                        aria-label={t(
                                            copiedMd ? "Copied markdown" : "Copy markdown",
                                        )}
                                        title={t(copiedMd ? "Copied markdown" : "Copy markdown")}
                                        onClick={() => copyMd(item.text)}
                                    >
                                        {copiedMd ? (
                                            <Ic.CheckIcon size={12} />
                                        ) : (
                                            <Ic.CopyIcon size={12} />
                                        )}
                                        <span>{t(copiedMd ? "Copied" : "Copy")}</span>
                                    </button>
                                )}
                                {showTurnFooter && turn && p.onForkFromTurn && (
                                    <button
                                        type="button"
                                        className="step-assistant-action-btn"
                                        data-testid="turn-fork-btn"
                                        title={t("Fork conversation from this turn")}
                                        onClick={() => p.onForkFromTurn!(turn.id)}
                                    >
                                        <Ic.GitBranchIcon size={12} />
                                        <span>{t("Fork from here")}</span>
                                    </button>
                                )}
                                {showRestore &&
                                    turn &&
                                    p.onRollbackTurn &&
                                    (confirmRollback && canRollback ? (
                                        <span
                                            className="turn-restore-confirm"
                                            data-testid="turn-restore-confirm"
                                        >
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() => setConfirmRollback(false)}
                                            >
                                                {t("Cancel")}
                                            </Btn>
                                            <Btn
                                                size="xs"
                                                variant="danger"
                                                onClick={() => {
                                                    setConfirmRollback(false);
                                                    p.onRollbackTurn!(turn.id);
                                                }}
                                            >
                                                {t("Confirm Restore")}
                                            </Btn>
                                        </span>
                                    ) : (
                                        <button
                                            type="button"
                                            className="turn-restore-btn"
                                            disabled={!canRollback}
                                            title={
                                                canRollback
                                                    ? t("Restore checkpoint {ref}", {
                                                          ref: turn.checkpointRef ?? "",
                                                      })
                                                    : t(
                                                          "Current driver does not support conversation rollback",
                                                      )
                                            }
                                            onClick={() => setConfirmRollback(true)}
                                        >
                                            <Ic.RotateCcwIcon size={12} />
                                            <span>{t("Restore checkpoint")}</span>
                                        </button>
                                    ))}
                            </div>
                            <div className="step-assistant-meta">
                                {usage &&
                                    (cachePct !== undefined || (tps && tps > 0) || validDur) && (
                                        <div
                                            className="step-turn-telemetry"
                                            data-testid="turn-telemetry"
                                        >
                                            {cachePct !== undefined && (
                                                <span
                                                    className="turn-telemetry-pill turn-telemetry-pill--cache tabular-nums"
                                                    title={`Prompt cache hit rate: ${cachePct}% (${Fmt.formatCompactNumber(usage.cachedTokens ?? 0)} cached)`}
                                                >
                                                    {t("Cache {pct}%", { pct: cachePct })}
                                                </span>
                                            )}
                                            {tps !== undefined && tps > 0 && (
                                                <span
                                                    className="turn-telemetry-pill tabular-nums"
                                                    title={`${usage.outputTokens.toLocaleString()} output tokens`}
                                                >
                                                    {tps} tok/s
                                                </span>
                                            )}
                                            {validDur !== undefined && (
                                                <span className="turn-telemetry-pill tabular-nums">
                                                    {Fmt.formatDurationMs(validDur)}
                                                </span>
                                            )}
                                        </div>
                                    )}
                                {!streaming && time && (
                                    <span className="step-assistant-time tabular-nums">{time}</span>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            );
        }

        case "thinking":
            return (
                <ReasoningRowView
                    item={item}
                    highlighted={highlighted}
                    timestampFormat={timestampFormat}
                    onOpenFile={p.onOpenFile}
                    onRunCommand={p.onRunCommand}
                />
            );
        case "tool_call":
            return (
                <SemanticToolCallView
                    item={item}
                    highlighted={highlighted}
                    onOpenFile={p.onOpenFile}
                />
            );
        case "agent_event":
            return (
                <div className={`step-agent-event${hl}`} data-item-id={item.id}>
                    <div className="step-agent-event-main">
                        <Ic.UsersIcon size={13} style={{ color: "var(--text-muted)" }} />
                        <span className="step-source-tag mono">
                            {t(AGENT_EVENT_LABELS[item.eventKind] ?? item.eventKind)}
                        </span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </div>
                    <Btn dir="ltr" onClick={() => p.onJumpToPath(item.targetPath)}>
                        <span className="mono">{item.targetPath}</span>
                        <Ic.ArrowUpRightIcon size={12} />
                    </Btn>
                </div>
            );
        case "diff_summary": {
            const add = item.files.reduce((s, f) => s + f.additions, 0);
            const del = item.files.reduce((s, f) => s + f.deletions, 0);
            return (
                <div className={`step-diff-card${hl}`} data-item-id={item.id}>
                    <div className="step-diff-header">
                        <div className="step-diff-title">
                            <Ic.FileDiffIcon size={13} />
                            <span>
                                {t(
                                    item.files.length === 1
                                        ? "{count} file changed"
                                        : "{count} files changed",
                                    {
                                        count: item.files.length,
                                    },
                                )}
                            </span>
                            <DiffStats add={add} del={del} />
                        </div>
                        <Btn onClick={p.onOpenDiffTab}>
                            {t("Inspect Diff")} <Ic.ArrowUpRightIcon size={12} />
                        </Btn>
                    </div>
                    {item.files.slice(0, 6).map((f) => (
                        <div key={f.path} className="step-diff-file-row" dir="ltr">
                            <span className="step-diff-file-name">{f.path}</span>
                            <DiffStats add={f.additions} del={f.deletions} />
                        </div>
                    ))}
                </div>
            );
        }
        case "approval": {
            const v: BadgeVariant =
                item.status === "approved"
                    ? "emerald"
                    : item.status === "denied"
                      ? "rose"
                      : "amber";
            return (
                <div className={`process-approval-row${hl}`} data-item-id={item.id}>
                    <span className="tool-semantic-header-left">
                        <Ic.ShieldAlertIcon size={12} style={{ color: "var(--accent-amber)" }} />
                        <span className="mono step-tool-name">{item.toolName}</span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </span>
                    <Tag variant={v}>
                        {t(
                            APPROVAL_OUTCOME_LABELS[item.decision ?? item.status] ??
                                item.decision ??
                                item.status,
                        )}
                    </Tag>
                </div>
            );
        }
        case "system_notice": {
            if (item.handoff || item.id.startsWith("notice:handoff:")) {
                const meta = item.handoff;
                return (
                    <div
                        className={`handoff-inline-wrap${hl}`}
                        data-item-id={item.id}
                        data-testid="handoff-completed-row"
                    >
                        <button
                            type="button"
                            className="handoff-inline-row handoff-inline-row--clickable"
                            aria-expanded={handoffExpanded}
                            title={t("Click to preview handoff context")}
                            onClick={() => setHandoffExpanded((x) => !x)}
                        >
                            <Ic.ArrowLeftRightIcon size={14} className="handoff-inline-icon" />
                            <span className="handoff-inline-label">{t("Context handed off")}</span>
                            {meta && <HandoffRoute drivers={p.drivers} {...meta} />}
                        </button>
                        {handoffExpanded && (
                            <div
                                className="handoff-inline-preview"
                                data-testid="handoff-preview-panel"
                            >
                                {meta && (
                                    <div className="handoff-preview-meta">
                                        {t("Reason: {reason}", {
                                            reason: t(
                                                HANDOFF_REASON_LABELS[meta.reason] ?? meta.reason,
                                            ),
                                        })}
                                    </div>
                                )}
                                <pre className="handoff-preview-text">{item.text}</pre>
                            </div>
                        )}
                    </div>
                );
            }
            const tagVariant: BadgeVariant =
                item.level === "error" ? "rose" : item.level === "warning" ? "amber" : "neutral";
            return (
                <div
                    className={`step-notice${item.level === "error" || item.level === "warning" ? ` step-notice--${item.level}` : ""}${hl}`}
                    data-item-id={item.id}
                >
                    <Tag variant={tagVariant}>
                        {t(NOTICE_LEVEL_LABELS[item.level] ?? item.level)}
                    </Tag>
                    <span>{item.text}</span>
                </div>
            );
        }
    }
});
