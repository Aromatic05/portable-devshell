import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatRelativeTime, getRunStateDotClass } from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Btn, IconBtn, Tag } from "../ui/Primitives.js";
import type { ResolveApprovalPayload } from "./ComposerBanner.js";
import type { AnswerQuestionPayload } from "./QuestionBanner.js";

export interface InboxPopoverProps {
    pendingApprovals: readonly C.ApprovalRecord[];
    pendingQuestions?: readonly C.UserQuestionRecord[];
    threads: readonly C.ThreadRecord[];
    activeThreadId?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    onBeforeOpen?: () => void;
    onResolveApproval: (payload: ResolveApprovalPayload) => Promise<void>;
    onAnswerQuestion?: (payload: AnswerQuestionPayload) => Promise<void>;
    onSelectThread: (threadId: string) => void;
}

export function InboxPopover({
    pendingApprovals,
    pendingQuestions = [],
    threads,
    activeThreadId,
    open: ctrlOpen,
    onOpenChange,
    onBeforeOpen,
    onResolveApproval,
    onAnswerQuestion,
    onSelectThread,
}: InboxPopoverProps) {
    const { t } = useI18n();
    const [unctrlOpen, setUnctrlOpen] = useState(false);
    const open = ctrlOpen ?? unctrlOpen;
    const setOpen = (next: boolean | ((p: boolean) => boolean)) => {
        const res = typeof next === "function" ? next(open) : next;
        if (res && !open) onBeforeOpen?.();
        if (ctrlOpen === undefined) setUnctrlOpen(res);
        onOpenChange?.(res);
    };
    const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const setOpenRef = useRef(setOpen);
    setOpenRef.current = setOpen;

    const threadById = useMemo(() => new Map(threads.map((t) => [t.id, t])), [threads]);
    const { attention, activity } = useMemo(() => {
        const sorted = threads
            .filter((t) => t.lifecycle !== "archived")
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const att = sorted.filter((t) => t.runState === "failed" || t.unread === true);
        const rec = sorted.filter((t) => t.runState === "completed" && !att.includes(t));
        const top = att.slice(0, 5);
        return { attention: top, activity: [...top, ...rec.slice(0, Math.max(0, 6 - att.length))] };
    }, [threads]);

    const totalPending = pendingApprovals.length + pendingQuestions.length;
    const hasPending = totalPending > 0;

    useEffect(() => {
        if (!open) return undefined;
        const onOut = (e: MouseEvent) => {
            if (wrapRef.current && !wrapRef.current.contains(e.target as Node))
                setOpenRef.current(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setOpenRef.current(false);
            }
        };
        window.addEventListener("mousedown", onOut);
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("mousedown", onOut);
            window.removeEventListener("keydown", onKey);
        };
    }, [open]);

    const runBusy = async (key: string, fn: () => Promise<void>) => {
        if (busyIds.has(key)) return;
        setBusyIds((p) => new Set(p).add(key));
        try {
            await fn();
        } finally {
            setBusyIds((p) => {
                const n = new Set(p);
                n.delete(key);
                return n;
            });
        }
    };
    const jump = (tid: string) => {
        setOpen(false);
        onSelectThread(tid);
    };

    return (
        <div ref={wrapRef} className="inbox-popover-wrap">
            <IconBtn
                variant={open ? "secondary" : "ghost"}
                className="inbox-trigger-btn"
                testId="inbox-popover-trigger"
                label={
                    hasPending
                        ? t("Approvals and activity inbox ({count} pending)", {
                              count: totalPending,
                          })
                        : t("Approvals and activity inbox")
                }
                title={
                    hasPending
                        ? t("{count} pending", { count: totalPending })
                        : t("Approvals & Activity Inbox")
                }
                aria-expanded={open}
                onClick={() => setOpen((p) => !p)}
            >
                <svg
                    width={15}
                    height={15}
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
                {hasPending ? (
                    <span className="inbox-count-badge tabular-nums" aria-hidden="true">
                        {totalPending > 99 ? "99+" : totalPending}
                    </span>
                ) : attention.length > 0 ? (
                    <span className="inbox-attention-dot" aria-hidden="true" />
                ) : null}
            </IconBtn>

            {open && (
                <div
                    className="inbox-popover"
                    role="dialog"
                    aria-label={t("Approvals and activity inbox")}
                    data-testid="inbox-popover"
                >
                    <div className="inbox-popover-head">
                        <span className="inbox-popover-title">{t("Inbox")}</span>
                        {hasPending && (
                            <Tag variant="amber">
                                {t("{count} pending", { count: totalPending })}
                            </Tag>
                        )}
                    </div>
                    <div className="inbox-popover-body">
                        {pendingQuestions.length > 0 && (
                            <>
                                <section
                                    className="inbox-section"
                                    aria-label={t("Pending Questions")}
                                >
                                    <div className="inbox-section-label">
                                        {t("Pending Questions")}
                                    </div>
                                    <div className="inbox-list">
                                        {pendingQuestions.map((q) => {
                                            const busy = busyIds.has(`q:${q.id}`);
                                            const quick = q.multiSelect
                                                ? []
                                                : (q.options ?? []).slice(0, 3);
                                            return (
                                                <div
                                                    key={q.id}
                                                    className="inbox-question-card"
                                                    data-testid={`inbox-question-${q.id}`}
                                                >
                                                    <div className="inbox-approval-top">
                                                        <span
                                                            className="inbox-approval-thread"
                                                            dir="auto"
                                                        >
                                                            <Ic.MessageSquareIcon
                                                                size={12}
                                                                style={{
                                                                    color: "var(--accent-blue-text)",
                                                                    flexShrink: 0,
                                                                }}
                                                            />
                                                            <span className="inbox-ellipsis">
                                                                {threadById.get(q.threadId)
                                                                    ?.title ?? q.threadId}
                                                            </span>
                                                        </span>
                                                        <span className="inbox-item-time tabular-nums">
                                                            {formatRelativeTime(q.createdAt)}
                                                        </span>
                                                    </div>
                                                    {q.header && (
                                                        <div
                                                            className="inbox-question-header"
                                                            dir="auto"
                                                        >
                                                            {q.header}
                                                        </div>
                                                    )}
                                                    <div
                                                        className="inbox-approval-summary"
                                                        dir="auto"
                                                    >
                                                        {q.prompt}
                                                    </div>
                                                    <div className="inbox-approval-actions">
                                                        {onAnswerQuestion &&
                                                            quick.map((o) => (
                                                                <Btn
                                                                    key={o.id}
                                                                    disabled={busy}
                                                                    onClick={() =>
                                                                        void runBusy(
                                                                            `q:${q.id}`,
                                                                            () =>
                                                                                onAnswerQuestion({
                                                                                    questionId:
                                                                                        q.id,
                                                                                    selectedOptionIds:
                                                                                        [o.id],
                                                                                }),
                                                                        )
                                                                    }
                                                                >
                                                                    {o.label}
                                                                </Btn>
                                                            ))}
                                                        {onAnswerQuestion && (
                                                            <Btn
                                                                variant="ghost"
                                                                disabled={busy}
                                                                icon={<Ic.XIcon size={11} />}
                                                                onClick={() =>
                                                                    void runBusy(`q:${q.id}`, () =>
                                                                        onAnswerQuestion({
                                                                            questionId: q.id,
                                                                            cancelled: true,
                                                                        }),
                                                                    )
                                                                }
                                                            >
                                                                {t("Dismiss")}
                                                            </Btn>
                                                        )}
                                                        <Btn
                                                            variant="ghost"
                                                            className="inbox-open-thread-btn"
                                                            onClick={() => jump(q.threadId)}
                                                        >
                                                            {t("Open Thread")}{" "}
                                                            <Ic.ArrowUpRightIcon size={11} />
                                                        </Btn>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </section>
                                <div className="inbox-divider" />
                            </>
                        )}

                        <section className="inbox-section" aria-label={t("Pending Approvals")}>
                            <div className="inbox-section-label">{t("Pending Approvals")}</div>
                            {!pendingApprovals.length ? (
                                <div className="inbox-empty-note">{t("No pending approvals.")}</div>
                            ) : (
                                <div className="inbox-list">
                                    {pendingApprovals.map((a) => {
                                        const busy = busyIds.has(`a:${a.id}`);
                                        const resolve = (
                                            decision: ResolveApprovalPayload["decision"],
                                        ) =>
                                            void runBusy(`a:${a.id}`, () =>
                                                onResolveApproval({ approvalId: a.id, decision }),
                                            );
                                        return (
                                            <div
                                                key={a.id}
                                                className="inbox-approval-card"
                                                data-testid={`inbox-approval-${a.id}`}
                                            >
                                                <div className="inbox-approval-top">
                                                    <span
                                                        className="inbox-approval-thread"
                                                        dir="auto"
                                                    >
                                                        <Ic.ShieldAlertIcon
                                                            size={12}
                                                            style={{
                                                                color: "var(--accent-amber-text)",
                                                                flexShrink: 0,
                                                            }}
                                                        />
                                                        <span className="inbox-ellipsis">
                                                            {threadById.get(a.threadId)?.title ??
                                                                a.threadPath}
                                                        </span>
                                                    </span>
                                                    <span className="inbox-item-time tabular-nums">
                                                        {formatRelativeTime(a.createdAt)}
                                                    </span>
                                                </div>
                                                <div className="inbox-approval-tool mono" dir="ltr">
                                                    {a.toolName}
                                                </div>
                                                <div className="inbox-approval-summary" dir="auto">
                                                    {a.summary}
                                                </div>
                                                <div className="inbox-approval-actions">
                                                    <Btn
                                                        variant="success"
                                                        disabled={busy}
                                                        icon={<Ic.CheckIcon size={11} />}
                                                        onClick={() => resolve("approve")}
                                                    >
                                                        {t("Approve")}
                                                    </Btn>
                                                    <Btn
                                                        disabled={busy}
                                                        onClick={() => resolve("approve_session")}
                                                    >
                                                        {t("Session")}
                                                    </Btn>
                                                    <Btn
                                                        variant="danger"
                                                        disabled={busy}
                                                        icon={<Ic.XIcon size={11} />}
                                                        onClick={() => resolve("deny")}
                                                    >
                                                        {t("Deny")}
                                                    </Btn>
                                                    <Btn
                                                        variant="ghost"
                                                        className="inbox-open-thread-btn"
                                                        onClick={() => jump(a.threadId)}
                                                    >
                                                        {t("Open Thread")}{" "}
                                                        <Ic.ArrowUpRightIcon size={11} />
                                                    </Btn>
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
                            aria-label={t("Needs Attention & Recent")}
                        >
                            <div className="inbox-section-label">
                                {t("Needs Attention & Recent")}
                            </div>
                            {!activity.length ? (
                                <div className="inbox-empty-note">{t("All caught up.")}</div>
                            ) : (
                                <div className="inbox-list">
                                    {activity.map((th) => {
                                        const [lbl, v] =
                                            th.runState === "failed"
                                                ? (["Failed", "rose"] as const)
                                                : th.unread
                                                  ? (["Unread", "blue"] as const)
                                                  : (["Completed", "emerald"] as const);
                                        return (
                                            <button
                                                key={th.id}
                                                type="button"
                                                className={`inbox-activity-row${th.id === activeThreadId ? " inbox-activity-row--active" : ""}`}
                                                onClick={() => jump(th.id)}
                                            >
                                                <span
                                                    className={getRunStateDotClass(th.runState)}
                                                    aria-hidden="true"
                                                />
                                                <span className="inbox-activity-title" dir="auto">
                                                    {th.title}
                                                </span>
                                                <Tag variant={v}>{t(lbl)}</Tag>
                                                <span className="inbox-item-time tabular-nums">
                                                    {formatRelativeTime(
                                                        th.lastActivity ?? th.updatedAt,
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
            )}
        </div>
    );
}
