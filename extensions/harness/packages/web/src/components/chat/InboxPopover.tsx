import type {
    ApprovalRecord,
    ThreadRecord,
    UserQuestionRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatRelativeTime, getRunStateDotClass } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpRightIcon,
    CheckIcon,
    MessageSquareIcon,
    ShieldAlertIcon,
    XIcon,
} from "../ui/Icons.js";
import type { ResolveApprovalPayload } from "./ComposerBanner.js";
import type { AnswerQuestionPayload } from "./QuestionBanner.js";

export interface InboxPopoverProps {
    pendingApprovals: readonly ApprovalRecord[];
    pendingQuestions?: readonly UserQuestionRecord[];
    threads: readonly ThreadRecord[];
    activeThreadId?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    onBeforeOpen?: () => void;
    onResolveApproval: (payload: ResolveApprovalPayload) => Promise<void>;
    onAnswerQuestion?: (payload: AnswerQuestionPayload) => Promise<void>;
    onSelectThread: (threadId: string) => void;
}

function BellIcon({ size = 15 }: { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.65}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 4.5 1.8 6.2 2.5 7H4c.7-.8 2.5-2.5 2.5-7Z" />
            <path d="M9.8 19a2.4 2.4 0 0 0 4.4 0" />
        </svg>
    );
}

export function InboxPopover({
    pendingApprovals,
    pendingQuestions = [],
    threads,
    activeThreadId,
    open: controlledOpen,
    onOpenChange,
    onBeforeOpen,
    onResolveApproval,
    onAnswerQuestion,
    onSelectThread,
}: InboxPopoverProps) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const open = controlledOpen ?? uncontrolledOpen;
    const setOpen = (next: boolean | ((prev: boolean) => boolean)): void => {
        const resolved = typeof next === "function" ? next(open) : next;
        if (resolved && !open) {
            onBeforeOpen?.();
        }
        if (controlledOpen === undefined) {
            setUncontrolledOpen(resolved);
        }
        onOpenChange?.(resolved);
    };
    const [busyApprovalIds, setBusyApprovalIds] = useState<ReadonlySet<string>>(() => new Set());
    const [busyQuestionIds, setBusyQuestionIds] = useState<ReadonlySet<string>>(() => new Set());
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const setOpenRef = useRef(setOpen);
    setOpenRef.current = setOpen;

    const threadById = useMemo(() => {
        const map = new Map<string, ThreadRecord>();
        for (const thread of threads) {
            map.set(thread.id, thread);
        }
        return map;
    }, [threads]);

    const { attentionThreads, recentThreads } = useMemo(() => {
        const sorted = [...threads]
            .filter((t) => t.lifecycle !== "archived")
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

        const attention: ThreadRecord[] = [];
        const recent: ThreadRecord[] = [];
        for (const thread of sorted) {
            if (thread.runState === "failed" || thread.unread === true) {
                attention.push(thread);
            } else if (thread.runState === "completed") {
                recent.push(thread);
            }
        }
        return {
            attentionThreads: attention.slice(0, 5),
            recentThreads: recent.slice(0, Math.max(0, 6 - attention.length)),
        };
    }, [threads]);

    const activityThreads = useMemo(
        () => [...attentionThreads, ...recentThreads],
        [attentionThreads, recentThreads],
    );

    const totalPendingCount = pendingApprovals.length + pendingQuestions.length;
    const hasPending = totalPendingCount > 0;
    const hasAttentionDot = !hasPending && attentionThreads.length > 0;

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutside = (event: MouseEvent): void => {
            if (wrapRef.current !== null && !wrapRef.current.contains(event.target as Node)) {
                setOpenRef.current(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setOpenRef.current(false);
            }
        };
        window.addEventListener("mousedown", handleOutside);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("mousedown", handleOutside);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [open]);

    const handleResolve = async (
        approvalId: string,
        decision: ResolveApprovalPayload["decision"],
    ): Promise<void> => {
        if (busyApprovalIds.has(approvalId)) {
            return;
        }
        setBusyApprovalIds((prev) => {
            const next = new Set(prev);
            next.add(approvalId);
            return next;
        });
        try {
            await onResolveApproval({ approvalId, decision });
        } finally {
            setBusyApprovalIds((prev) => {
                const next = new Set(prev);
                next.delete(approvalId);
                return next;
            });
        }
    };

    const handleAnswerQuestion = async (payload: AnswerQuestionPayload): Promise<void> => {
        if (onAnswerQuestion === undefined || busyQuestionIds.has(payload.questionId)) {
            return;
        }
        setBusyQuestionIds((prev) => {
            const next = new Set(prev);
            next.add(payload.questionId);
            return next;
        });
        try {
            await onAnswerQuestion(payload);
        } finally {
            setBusyQuestionIds((prev) => {
                const next = new Set(prev);
                next.delete(payload.questionId);
                return next;
            });
        }
    };

    const handleJumpThread = (threadId: string): void => {
        setOpen(false);
        onSelectThread(threadId);
    };

    return (
        <div ref={wrapRef} className="inbox-popover-wrap">
            <Button
                variant={open ? "secondary" : "ghost"}
                size="icon"
                className="inbox-trigger-btn"
                data-testid="inbox-popover-trigger"
                aria-label={
                    hasPending
                        ? `Approvals and activity inbox (${totalPendingCount} pending)`
                        : "Approvals and activity inbox"
                }
                aria-expanded={open}
                title={
                    hasPending
                        ? `${totalPendingCount} pending item${totalPendingCount === 1 ? "" : "s"}`
                        : "Approvals & Activity Inbox"
                }
                onClick={() => setOpen((prev) => !prev)}
            >
                <BellIcon size={15} />
                {hasPending ? (
                    <span className="inbox-count-badge tabular-nums" aria-hidden="true">
                        {totalPendingCount > 99 ? "99+" : totalPendingCount}
                    </span>
                ) : hasAttentionDot ? (
                    <span className="inbox-attention-dot" aria-hidden="true" />
                ) : null}
            </Button>

            {open ? (
                <div
                    className="inbox-popover"
                    role="dialog"
                    aria-label="Approvals and activity inbox"
                    data-testid="inbox-popover"
                >
                    <div className="inbox-popover-head">
                        <span className="inbox-popover-title">Inbox</span>
                        {hasPending ? (
                            <Badge variant="amber" size="xs">
                                {totalPendingCount} pending
                            </Badge>
                        ) : null}
                    </div>

                    <div className="inbox-popover-body">
                        {pendingQuestions.length > 0 ? (
                            <>
                                <section className="inbox-section" aria-label="Pending questions">
                                    <div className="inbox-section-label">Pending Questions</div>
                                    <div className="inbox-list">
                                        {pendingQuestions.map((question) => {
                                            const thread = threadById.get(question.threadId);
                                            const threadLabel = thread?.title ?? question.threadId;
                                            const busy = busyQuestionIds.has(question.id);
                                            const quickOptions =
                                                question.multiSelect === true
                                                    ? []
                                                    : (question.options ?? []).slice(0, 3);
                                            return (
                                                <div
                                                    key={question.id}
                                                    className="inbox-question-card"
                                                    data-testid={`inbox-question-${question.id}`}
                                                >
                                                    <div className="inbox-approval-top">
                                                        <span
                                                            className="inbox-approval-thread"
                                                            dir="auto"
                                                        >
                                                            <MessageSquareIcon
                                                                size={12}
                                                                style={{
                                                                    color: "var(--accent-blue-text)",
                                                                    flexShrink: 0,
                                                                }}
                                                            />
                                                            <span className="inbox-ellipsis">
                                                                {threadLabel}
                                                            </span>
                                                        </span>
                                                        <span className="inbox-item-time tabular-nums">
                                                            {formatRelativeTime(question.createdAt)}
                                                        </span>
                                                    </div>

                                                    {question.header !== undefined ? (
                                                        <div
                                                            className="inbox-question-header"
                                                            dir="auto"
                                                        >
                                                            {question.header}
                                                        </div>
                                                    ) : null}

                                                    <div
                                                        className="inbox-approval-summary"
                                                        dir="auto"
                                                    >
                                                        {question.prompt}
                                                    </div>

                                                    <div className="inbox-approval-actions">
                                                        {onAnswerQuestion !== undefined
                                                            ? quickOptions.map((opt) => (
                                                                  <Button
                                                                      key={opt.id}
                                                                      variant="secondary"
                                                                      size="xs"
                                                                      disabled={busy}
                                                                      onClick={() =>
                                                                          void handleAnswerQuestion(
                                                                              {
                                                                                  questionId:
                                                                                      question.id,
                                                                                  selectedOptionIds:
                                                                                      [opt.id],
                                                                              },
                                                                          )
                                                                      }
                                                                  >
                                                                      <span>{opt.label}</span>
                                                                  </Button>
                                                              ))
                                                            : null}
                                                        {onAnswerQuestion !== undefined ? (
                                                            <Button
                                                                variant="ghost"
                                                                size="xs"
                                                                disabled={busy}
                                                                onClick={() =>
                                                                    void handleAnswerQuestion({
                                                                        questionId: question.id,
                                                                        cancelled: true,
                                                                    })
                                                                }
                                                            >
                                                                <XIcon size={11} />
                                                                <span>Dismiss</span>
                                                            </Button>
                                                        ) : null}
                                                        <Button
                                                            variant="ghost"
                                                            size="xs"
                                                            className="inbox-open-thread-btn"
                                                            onClick={() =>
                                                                handleJumpThread(question.threadId)
                                                            }
                                                        >
                                                            <span>Open Thread</span>
                                                            <ArrowUpRightIcon size={11} />
                                                        </Button>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </section>
                                <div className="inbox-divider" />
                            </>
                        ) : null}
                        <section className="inbox-section" aria-label="Pending approvals">
                            <div className="inbox-section-label">Pending Approvals</div>
                            {pendingApprovals.length === 0 ? (
                                <div className="inbox-empty-note">No pending approvals.</div>
                            ) : (
                                <div className="inbox-list">
                                    {pendingApprovals.map((approval) => {
                                        const thread = threadById.get(approval.threadId);
                                        const threadLabel = thread?.title ?? approval.threadPath;
                                        const busy = busyApprovalIds.has(approval.id);
                                        return (
                                            <div
                                                key={approval.id}
                                                className="inbox-approval-card"
                                                data-testid={`inbox-approval-${approval.id}`}
                                            >
                                                <div className="inbox-approval-top">
                                                    <span
                                                        className="inbox-approval-thread"
                                                        dir="auto"
                                                    >
                                                        <ShieldAlertIcon
                                                            size={12}
                                                            style={{
                                                                color: "var(--accent-amber-text)",
                                                                flexShrink: 0,
                                                            }}
                                                        />
                                                        <span className="inbox-ellipsis">
                                                            {threadLabel}
                                                        </span>
                                                    </span>
                                                    <span className="inbox-item-time tabular-nums">
                                                        {formatRelativeTime(approval.createdAt)}
                                                    </span>
                                                </div>

                                                <div className="inbox-approval-tool mono" dir="ltr">
                                                    {approval.toolName}
                                                </div>
                                                <div className="inbox-approval-summary" dir="auto">
                                                    {approval.summary}
                                                </div>

                                                <div className="inbox-approval-actions">
                                                    <Button
                                                        variant="success"
                                                        size="xs"
                                                        disabled={busy}
                                                        onClick={() =>
                                                            void handleResolve(
                                                                approval.id,
                                                                "approve",
                                                            )
                                                        }
                                                    >
                                                        <CheckIcon size={11} />
                                                        <span>Approve</span>
                                                    </Button>
                                                    <Button
                                                        variant="secondary"
                                                        size="xs"
                                                        disabled={busy}
                                                        onClick={() =>
                                                            void handleResolve(
                                                                approval.id,
                                                                "approve_session",
                                                            )
                                                        }
                                                    >
                                                        <span>Session</span>
                                                    </Button>
                                                    <Button
                                                        variant="danger"
                                                        size="xs"
                                                        disabled={busy}
                                                        onClick={() =>
                                                            void handleResolve(approval.id, "deny")
                                                        }
                                                    >
                                                        <XIcon size={11} />
                                                        <span>Deny</span>
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        className="inbox-open-thread-btn"
                                                        onClick={() =>
                                                            handleJumpThread(approval.threadId)
                                                        }
                                                    >
                                                        <span>Open Thread</span>
                                                        <ArrowUpRightIcon size={11} />
                                                    </Button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>

                        <div className="inbox-divider" />

                        <section
                            className="inbox-section"
                            aria-label="Needs attention and recent activity"
                        >
                            <div className="inbox-section-label">Needs Attention &amp; Recent</div>
                            {activityThreads.length === 0 ? (
                                <div className="inbox-empty-note">All caught up.</div>
                            ) : (
                                <div className="inbox-list">
                                    {activityThreads.map((thread) => {
                                        const isCurrent = thread.id === activeThreadId;
                                        const statusBadge =
                                            thread.runState === "failed"
                                                ? { label: "Failed", variant: "rose" as const }
                                                : thread.unread === true
                                                  ? { label: "Unread", variant: "blue" as const }
                                                  : {
                                                        label: "Completed",
                                                        variant: "emerald" as const,
                                                    };
                                        return (
                                            <button
                                                key={thread.id}
                                                type="button"
                                                className={`inbox-activity-row${isCurrent ? " inbox-activity-row--active" : ""}`}
                                                onClick={() => handleJumpThread(thread.id)}
                                            >
                                                <span
                                                    className={getRunStateDotClass(thread.runState)}
                                                    aria-hidden="true"
                                                />
                                                <span className="inbox-activity-title" dir="auto">
                                                    {thread.title}
                                                </span>
                                                <Badge variant={statusBadge.variant} size="xs">
                                                    {statusBadge.label}
                                                </Badge>
                                                <span className="inbox-item-time tabular-nums">
                                                    {formatRelativeTime(
                                                        thread.lastActivity ?? thread.updatedAt,
                                                    )}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </div>
                </div>
            ) : null}
        </div>
    );
}
