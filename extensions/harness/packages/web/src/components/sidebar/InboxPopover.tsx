import type { Interaction, Session } from "@portable-devshell/harness-contracts";
import { useRef, type FormEvent, type ReactNode, type RefObject } from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { extractToolArgPreview, formatRelativeTime, stripToolPrefix } from "../../lib/format.js";
import s from "../../styles/Shell.module.css";
import { BellIcon, CheckIcon, ShieldAlertIcon } from "../ui/Icons.js";
import { Popover } from "../ui/Popover.js";
import { Btn, IconBtn, Input, Tag, type ButtonVariant } from "../ui/Primitives.js";

export interface InboxPopoverProps {
    readonly open: boolean;
    readonly onOpenChange: (open: boolean) => void;
    readonly activeSessionId?: string;
    readonly className?: string;
    readonly fallbackAnchorRef?: RefObject<HTMLElement | null>;
}

const byUpd = (a: Session, b: Session) => b.updatedAt.localeCompare(a.updatedAt);

export function InboxPopover({
    open,
    onOpenChange,
    activeSessionId,
    className,
    fallbackAnchorRef,
}: InboxPopoverProps) {
    const { client } = useHarnessClient();
    const { sessions, threads, inbox, projects, pendingInteractions } = useHarnessSelector(
        (st) => ({
            sessions: st.server.sessions,
            threads: st.server.threads,
            inbox: st.server.inbox,
            projects: st.server.projects,
            pendingInteractions: st.server.pendingInteractions,
        }),
        (a, b) =>
            a.sessions === b.sessions &&
            a.threads === b.threads &&
            a.inbox === b.inbox &&
            a.projects === b.projects &&
            a.pendingInteractions === b.pendingInteractions,
    );
    const { locale, t } = useI18n();
    const run = useRunAction();
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const anchorRef: RefObject<HTMLElement | null> =
        open && fallbackAnchorRef && !triggerRef.current?.getClientRects().length
            ? fallbackAnchorRef
            : triggerRef;

    const allSessions = Object.values(sessions);
    const pending = Object.values(pendingInteractions)
        .filter((i) => i.status === "pending")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const questions = pending.filter((i) => i.kind === "question");
    const approvals = pending.filter((i) => i.kind === "approval");
    const unread = allSessions
        .filter((x) => x.lifecycle !== "archived" && inbox[x.id]?.unread)
        .sort(byUpd);
    const failedIds = new Set(
        Object.values(threads).flatMap((th) => (th.status === "failed" ? [th.sessionId] : [])),
    );
    const attention = [
        ...unread,
        ...allSessions
            .filter((x) => x.lifecycle === "alive" && failedIds.has(x.id) && !inbox[x.id]?.unread)
            .sort(byUpd),
    ];
    const badgeCount = pending.length + unread.length;

    const markRead = (id: string) => client.inbox.markUnread({ sessionId: id, unread: false });
    const jump = (threadId: string, fallbackSid?: string) => {
        const th = threads[threadId];
        const sid = th?.sessionId ?? fallbackSid;
        if (sid) {
            client.navigate({ view: "chat", sessionId: sid, ...(th ? { threadId: th.id } : {}) });
            if (inbox[sid]?.unread) void markRead(sid).catch(() => {});
        }
        onOpenChange(false);
    };
    const resolve = (id: string, decision: "allow" | "allow_session" | "deny") =>
        void run(() => client.threads.resolveInteraction({ interactionId: id, decision }));
    const answer = (id: string, text: string, qid?: string, val?: string) =>
        void run(() =>
            client.threads.resolveInteraction({
                interactionId: id,
                ...(qid ? { answers: { [qid]: val ?? text } } : {}),
                text,
            }),
        );
    const submitReply = (item: Interaction, e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const text = String(new FormData(e.currentTarget).get("answer") ?? "").trim();
        if (text) {
            e.currentTarget.reset();
            answer(item.id, text, item.questions?.[0]?.id);
        }
    };
    const btn = (label: string, onClick: () => void, variant?: ButtonVariant, key?: string) => (
        <Btn key={key} size="xs" variant={variant} onClick={onClick}>
            {label}
        </Btn>
    );
    const sessOf = (threadId: string) =>
        threads[threadId] ? sessions[threads[threadId]!.sessionId] : undefined;
    const card = (item: Interaction, head: ReactNode, meta: string, actions: ReactNode) => {
        const sid = threads[item.threadId]?.sessionId;
        return (
            <div
                key={item.id}
                className={`${s.inboxRow} ${s.inboxRowUnread}`}
                style={{ flexDirection: "column", alignItems: "stretch" }}
                onClick={() => jump(item.threadId, sid)}
            >
                <div className="h-between">
                    {head}
                    <span className={s.inboxTime}>
                        {formatRelativeTime(item.createdAt, locale)}
                    </span>
                </div>
                {meta && <div className={`${s.inboxRowMeta} h-ellipsis`}>{meta}</div>}
                <div
                    className={s.inboxRowActions}
                    style={{ flexWrap: "wrap" }}
                    onClick={(e) => e.stopPropagation()}
                >
                    {actions}
                    {btn(t("Open Thread"), () => jump(item.threadId, sid), "ghost")}
                </div>
            </div>
        );
    };
    const renderQuestion = (item: Interaction) => {
        const q0 = item.questions?.[0];
        const multiQuestion = (item.questions?.length ?? 0) > 1;
        const opts = q0?.options ?? [];
        const controls = multiQuestion ? null : q0 && !q0.multiSelect && opts.length > 0 ? (
            opts
                .slice(0, 4)
                .map((o) =>
                    btn(
                        o.label,
                        () => answer(item.id, o.label, q0.id, o.value ?? o.label),
                        undefined,
                        o.value ?? o.label,
                    ),
                )
        ) : (
            <form className="h-row h-grow" onSubmit={(e) => submitReply(item, e)}>
                <Input
                    name="answer"
                    className="h-grow"
                    aria-label={t("Reply to agent question")}
                    placeholder={t("Type your reply and press Enter…")}
                />
                <Btn type="submit" size="xs" variant="primary">
                    {t("Send")}
                </Btn>
            </form>
        );
        return card(
            item,
            <span className={s.inboxRowTitle}>{q0?.question || item.title || t("Question")}</span>,
            sessOf(item.threadId)?.title ?? "",
            controls,
        );
    };
    const renderApproval = (item: Interaction) => {
        const prev = extractToolArgPreview(item.toolName ?? "", item.toolInput);
        const title = sessOf(item.threadId)?.title;
        return card(
            item,
            <span className="h-row h-grow">
                <ShieldAlertIcon size={13} />
                <span className={s.inboxRowTitle}>
                    {item.toolName ? stripToolPrefix(item.toolName) : (item.title ?? t("Approval"))}
                </span>
            </span>,
            title && prev ? `${title} · ${prev}` : (title ?? prev),
            <>
                {btn(t("Approve"), () => resolve(item.id, "allow"), "primary")}
                {btn(t("Session"), () => resolve(item.id, "allow_session"))}
                {btn(t("Deny"), () => resolve(item.id, "deny"), "danger")}
            </>,
        );
    };
    const renderAttention = (x: Session) => {
        const isUnread = Boolean(inbox[x.id]?.unread);
        const isFailed = failedIds.has(x.id);
        return (
            <div
                key={x.id}
                className={`${s.inboxRow}${isUnread ? ` ${s.inboxRowUnread}` : ""}`}
                aria-current={x.id === activeSessionId ? "page" : undefined}
                onClick={() => jump(x.activeThreadId ?? "", x.id)}
            >
                <span
                    className={`${s.sessionStatusDot} ${isFailed ? s.inboxDotFailed : s.inboxDotUnread}`}
                    aria-hidden="true"
                />
                <div className="h-col h-grow" style={{ gap: 1 }}>
                    <span className={s.inboxRowTitle}>{x.title}</span>
                    <span className={s.inboxRowMeta}>
                        {`${projects[x.projectId]?.name ?? t("Workspace")}${isFailed ? ` · ${t("Failed")}` : ""}`}
                    </span>
                </div>
                <span className={s.inboxTime}>{formatRelativeTime(x.updatedAt, locale)}</span>
                {isUnread && (
                    <IconBtn
                        label={t("Mark Read")}
                        onClick={(e) => (e.stopPropagation(), void run(() => markRead(x.id)))}
                    >
                        <CheckIcon size={13} />
                    </IconBtn>
                )}
            </div>
        );
    };

    const ariaLabel = pending.length
        ? t("Approvals and activity inbox ({count} pending)", { count: pending.length })
        : t("Approvals and activity inbox");

    return (
        <div className={className} style={{ position: "relative" }}>
            <button
                ref={triggerRef}
                type="button"
                className="h-btn h-btn-ghost h-icon-btn"
                style={{ position: "relative" }}
                aria-label={ariaLabel}
                aria-expanded={open}
                aria-haspopup="dialog"
                title={ariaLabel}
                data-testid="inbox-trigger"
                onClick={() => onOpenChange(!open)}
            >
                <BellIcon size={15} />
                {badgeCount > 0 && (
                    <span className={s.badgeCount} aria-hidden="true">
                        {badgeCount > 99 ? "99+" : badgeCount}
                    </span>
                )}
            </button>
            <Popover
                open={open}
                anchorRef={anchorRef}
                extraRefs={fallbackAnchorRef ? [triggerRef, fallbackAnchorRef] : [triggerRef]}
                onClose={() => onOpenChange(false)}
                placement="bottom"
                align="right"
                gap={6}
                ariaLabel={t("Approvals and activity inbox")}
                testId="inbox-popover"
                className={s.inboxPopover}
            >
                <div className={s.inboxHeader}>
                    <span className="harness-popover-title">{t("Inbox")}</span>
                    <div className="h-row">
                        {pending.length > 0 && (
                            <Tag variant="amber">
                                {t("{count} pending", { count: pending.length })}
                            </Tag>
                        )}
                        {unread.length > 0 &&
                            btn(
                                t("Mark Read"),
                                () =>
                                    void run(() => Promise.all(unread.map((u) => markRead(u.id)))),
                                "ghost",
                            )}
                    </div>
                </div>
                <div className={s.inboxList}>
                    {questions.length > 0 && (
                        <>
                            <section className={s.inboxSection}>
                                <div className={s.inboxSectionLabel}>{t("Pending Questions")}</div>
                                {questions.map(renderQuestion)}
                            </section>
                            <div className={s.inboxDivider} />
                        </>
                    )}
                    <section className={s.inboxSection}>
                        <div className={s.inboxSectionLabel}>{t("Pending Approvals")}</div>
                        {approvals.length > 0 ? (
                            approvals.map(renderApproval)
                        ) : (
                            <div className={s.inboxEmpty}>{t("No pending approvals.")}</div>
                        )}
                    </section>
                    <div className={s.inboxDivider} />
                    <section className={s.inboxSection}>
                        <div className={s.inboxSectionLabel}>{t("Needs Attention & Recent")}</div>
                        {attention.length > 0 ? (
                            attention.map(renderAttention)
                        ) : (
                            <div className={s.inboxEmpty}>{t("All caught up.")}</div>
                        )}
                    </section>
                </div>
            </Popover>
        </div>
    );
}
