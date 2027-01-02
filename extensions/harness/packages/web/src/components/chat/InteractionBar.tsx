import type { AttachmentRef, Interaction } from "@portable-devshell/harness-contracts";
import { useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent } from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import {
    extractShellCommand,
    extractToolFilePath,
    formatJsonPayload,
    stripToolPrefix,
} from "../../lib/format.js";
import {
    CheckIcon,
    ChevronRightIcon,
    MessageSquareIcon,
    PaperclipIcon,
    SendIcon,
    ShieldAlertIcon,
    XIcon,
} from "../ui/Icons.js";
import { Btn, Input, Tag } from "../ui/Primitives.js";
import styles from "../../styles/Chat.module.css";

function previewApprovalRule(inter: Interaction): string | undefined {
    if (!inter.toolName) return undefined;
    const base = stripToolPrefix(inter.toolName);
    const cmd = extractShellCommand(inter.toolInput).trim();
    if (cmd) {
        const firstTok = cmd.split(/\s+/u)[0];
        return firstTok ? `${base}(${firstTok} *)` : base;
    }
    const fp = extractToolFilePath(inter.toolInput);
    if (fp) return `${base}(${fp})`;
    return base;
}

interface QuestionDraftState {
    readonly answers: Readonly<Record<string, string | readonly string[]>>;
    readonly attachments: readonly AttachmentRef[];
    readonly uploading: boolean;
    readonly submitting: boolean;
}

function QuestionInteractionCard({ interaction }: { readonly interaction: Interaction }) {
    const { client, notify } = useHarnessClient();
    const { t } = useI18n();
    const runAction = useRunAction();

    // 1 combined useState for interactive selections + standalone attachments (0 leaks to draftsByThread!)
    const [draft, setDraft] = useState<QuestionDraftState>({
        answers: {},
        attachments: [],
        uploading: false,
        submitting: false,
    });
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const questions = interaction.questions ?? [];
    const hasMulti = questions.some((q) => q.multiSelect);

    const toggleOption = (qId: string, val: string, multi: boolean) => {
        setDraft((prev) => {
            if (!multi) {
                return { ...prev, answers: { ...prev.answers, [qId]: val } };
            }
            const cur = prev.answers[qId];
            const list = Array.isArray(cur) ? cur : [];
            const nextList = list.includes(val) ? list.filter((x) => x !== val) : [...list, val];
            return { ...prev, answers: { ...prev.answers, [qId]: nextList } };
        });
    };

    const uploadFiles = async (files: File[]) => {
        if (!files.length) return;
        setDraft((prev) => ({ ...prev, uploading: true }));
        const added: AttachmentRef[] = [];
        for (const file of files) {
            try {
                // Uses uploadStandaloneAttachment — NEVER touches draftsByThread (R20)
                const att = await client.uploadStandaloneAttachment(
                    file,
                    file.name || "attachment",
                );
                added.push(att);
            } catch (err) {
                notify(
                    err instanceof Error ? err.message : t("Failed to upload attachment."),
                    "error",
                );
            }
        }
        setDraft((prev) => ({
            ...prev,
            uploading: false,
            attachments: added.length > 0 ? [...prev.attachments, ...added] : prev.attachments,
        }));
    };

    const submit = async (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (draft.submitting || draft.uploading) return;
        const form = e.currentTarget;
        const formData = new FormData(form);
        const replyText = String(formData.get("reply") ?? "").trim();
        const hasAnswers = Object.keys(draft.answers).length > 0;
        if (!hasAnswers && !replyText && draft.attachments.length === 0) return;

        setDraft((prev) => ({ ...prev, submitting: true }));
        const res = await runAction(() =>
            client.threads.resolveInteraction({
                interactionId: interaction.id,
                ...(hasAnswers ? { answers: { ...draft.answers } } : {}),
                ...(replyText ? { text: replyText } : {}),
                ...(draft.attachments.length > 0 ? { attachments: draft.attachments } : {}),
            }),
        );
        if (res) form.reset();
        setDraft((prev) => ({ ...prev, submitting: false }));
    };

    const dismiss = async () => {
        if (draft.submitting) return;
        setDraft((prev) => ({ ...prev, submitting: true }));
        await runAction(() =>
            client.threads.resolveInteraction({
                interactionId: interaction.id,
                decision: "deny",
            }),
        );
        setDraft((prev) => ({ ...prev, submitting: false }));
    };

    return (
        <div
            className={`${styles.bannerCard} ${styles.bannerCardQuestion}`}
            data-testid="question-banner"
            data-question-id={interaction.id}
            role="region"
            aria-label={interaction.title || t("Question from agent")}
        >
            <div className={styles.bannerCardTop}>
                <div className={styles.bannerCardMeta}>
                    <MessageSquareIcon size={15} className={styles.questionIcon} />
                    <span className={styles.questionBannerHeader} dir="auto">
                        {interaction.title || t("Question")}
                    </span>
                    {hasMulti && <Tag variant="blue">{t("Multi-select")}</Tag>}
                </div>
                <div className={styles.bannerCardActions}>
                    <Btn
                        variant="ghost"
                        size="xs"
                        disabled={draft.submitting}
                        aria-label={t("Cancel question")}
                        icon={<XIcon size={12} />}
                        onClick={() => void dismiss()}
                    >
                        {t("Dismiss")}
                    </Btn>
                </div>
            </div>

            {interaction.description && (
                <div className={styles.questionPromptText} dir="auto">
                    {interaction.description}
                </div>
            )}

            {questions.map((q) => {
                const multi = Boolean(q.multiSelect);
                const cur = draft.answers[q.id];
                return (
                    <div key={q.id} className={styles.questionGroup}>
                        <div className={styles.questionPromptText} dir="auto">
                            {q.question}
                        </div>
                        {q.options && q.options.length > 0 && (
                            <div
                                className={styles.questionOptionsList}
                                role={multi ? "group" : "radiogroup"}
                                aria-label={t("Answer options")}
                            >
                                {q.options.map((opt) => {
                                    const val = opt.value ?? opt.label;
                                    const selected = Array.isArray(cur)
                                        ? cur.includes(val)
                                        : cur === val;
                                    return (
                                        <button
                                            key={val}
                                            type="button"
                                            role={multi ? "checkbox" : "radio"}
                                            aria-checked={selected}
                                            disabled={draft.submitting}
                                            className={`${styles.questionOptionPill}${selected ? ` ${styles.questionOptionPillSelected}` : ""}`}
                                            onClick={() => toggleOption(q.id, val, multi)}
                                        >
                                            <span
                                                className={[
                                                    styles.questionOptionCheck,
                                                    multi ? "" : styles.questionOptionRadio,
                                                    selected
                                                        ? styles.questionOptionCheckActive
                                                        : "",
                                                ]
                                                    .filter(Boolean)
                                                    .join(" ")}
                                                aria-hidden="true"
                                            >
                                                {selected && <CheckIcon size={10} />}
                                            </span>
                                            <span className={styles.questionOptionBody}>
                                                <span
                                                    className={styles.questionOptionLabel}
                                                    dir="auto"
                                                >
                                                    {opt.label}
                                                </span>
                                                {opt.description && (
                                                    <span
                                                        className={styles.questionOptionDesc}
                                                        dir="auto"
                                                    >
                                                        {opt.description}
                                                    </span>
                                                )}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                );
            })}

            {draft.attachments.length > 0 && (
                <div className={styles.attachmentRow}>
                    {draft.attachments.map((att) => (
                        <span key={att.id} className={styles.attachmentPill}>
                            <PaperclipIcon size={11} />
                            <span>{att.name}</span>
                            <button
                                type="button"
                                className={styles.attachmentRemoveBtn}
                                aria-label={`${t("Remove")} ${att.name}`}
                                onClick={() =>
                                    setDraft((prev) => ({
                                        ...prev,
                                        attachments: prev.attachments.filter(
                                            (a) => a.id !== att.id,
                                        ),
                                    }))
                                }
                            >
                                <XIcon size={10} />
                            </button>
                        </span>
                    ))}
                </div>
            )}

            <form className={styles.questionReplyRow} onSubmit={(e) => void submit(e)}>
                <Input
                    name="reply"
                    type="text"
                    className={styles.questionReplyInput}
                    aria-label={t("Reply to agent question")}
                    placeholder={
                        questions.some((q) => (q.options?.length ?? 0) > 0)
                            ? t("Or type a custom reply…")
                            : t("Type your reply and press Enter…")
                    }
                    disabled={draft.submitting}
                    onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
                        if (draft.submitting) return;
                        const files = Array.from(e.clipboardData.items ?? [])
                            .filter((item) => item.kind === "file")
                            .map((item) => item.getAsFile())
                            .filter((f): f is File => f !== null);
                        if (files.length > 0) {
                            e.preventDefault();
                            void uploadFiles(files);
                        }
                    }}
                />
                <div className={styles.questionReplyActions}>
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(e: ChangeEvent<HTMLInputElement>) => {
                            if (e.target.files?.length) {
                                void uploadFiles(Array.from(e.target.files));
                                e.target.value = "";
                            }
                        }}
                    />
                    <Btn
                        variant="ghost"
                        size="xs"
                        disabled={draft.submitting || draft.uploading}
                        aria-label={t("Attach file to answer")}
                        title={t("Attach file to answer")}
                        icon={<PaperclipIcon size={12} />}
                        onClick={() => fileInputRef.current?.click()}
                    />
                    <Btn
                        variant="primary"
                        size="xs"
                        type="submit"
                        disabled={draft.submitting || draft.uploading}
                        icon={<SendIcon size={11} />}
                    >
                        {draft.uploading ? t("Uploading...") : t("Submit")}
                    </Btn>
                </div>
            </form>
        </div>
    );
}

function ApprovalInteractionCard({
    interaction,
    busy,
    onDecide,
}: {
    readonly interaction: Interaction;
    readonly busy: boolean;
    readonly onDecide: (
        interactionId: string,
        decision: "allow" | "deny" | "allow_session" | "allow_project",
    ) => void;
}) {
    const { t } = useI18n();
    const ruleLabel = previewApprovalRule(interaction);
    const payload = formatJsonPayload(interaction.toolInput);

    return (
        <div
            className={`${styles.bannerCard} ${styles.bannerCardApproval}`}
            data-testid="approval-banner"
        >
            <div className={styles.bannerCardTop}>
                <div className={styles.bannerCardMeta}>
                    <ShieldAlertIcon size={15} className={styles.approvalIcon} />
                    <span className={styles.approvalToolName}>
                        {interaction.toolName || interaction.title || t("Approval required")}
                    </span>
                    {interaction.description && (
                        <span className={styles.bannerSummaryText}>
                            {` · ${interaction.description}`}
                        </span>
                    )}
                </div>
                <div className={styles.bannerCardActions}>
                    <Btn
                        variant="success"
                        size="xs"
                        disabled={busy}
                        icon={<CheckIcon size={12} />}
                        onClick={() => onDecide(interaction.id, "allow")}
                    >
                        {t("Approve")}
                    </Btn>
                    <Btn
                        variant="danger"
                        size="xs"
                        disabled={busy}
                        icon={<XIcon size={12} />}
                        onClick={() => onDecide(interaction.id, "deny")}
                    >
                        {t("Deny")}
                    </Btn>
                    <Btn
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onDecide(interaction.id, "allow_session")}
                    >
                        {t("Session")}
                    </Btn>
                    <Btn
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onDecide(interaction.id, "allow_project")}
                    >
                        {t("Allow in Project")}
                    </Btn>
                </div>
            </div>
            {ruleLabel && (
                <div className={styles.bannerRuleHint}>
                    {t("Rule: {label}", { label: ruleLabel })}
                </div>
            )}
            {payload && payload !== "{}" && (
                <details className={styles.approvalPayloadDetails}>
                    <summary className={styles.bannerDetailsToggle}>
                        <ChevronRightIcon size={11} className={styles.chevronRot} />
                        <span>{t("Details")}</span>
                    </summary>
                    <pre
                        className={styles.toolRawParamsPre}
                        dir="ltr"
                        data-testid="approval-input-payload"
                    >
                        {payload}
                    </pre>
                </details>
            )}
        </div>
    );
}

export interface InteractionBarProps {
    readonly interactions: readonly Interaction[];
    readonly childPendingInteractions?: readonly Interaction[];
    readonly sessionId?: string;
    readonly surface?: "main" | "sidechat" | "subagent";
    readonly onOpenSubagents?: (subagentId?: string) => void;
}

export function InteractionBar({
    interactions,
    childPendingInteractions = [],
    sessionId,
    surface = "main",
    onOpenSubagents,
}: InteractionBarProps) {
    const { client } = useHarnessClient();
    const threads = useHarnessSelector((s) => s.server.threads);
    const { t } = useI18n();
    const runAction = useRunAction();
    const [busyId, setBusyId] = useState<string | undefined>(undefined);

    const approvals = interactions.filter((i) => i.kind === "approval");
    const questions = interactions.filter((i) => i.kind === "question");

    // Group child pending interactions by threadId for compact jump pills on main surface
    const childGroups =
        surface === "main" && childPendingInteractions.length > 0
            ? Array.from(
                  childPendingInteractions.reduce((map, inter) => {
                      map.set(inter.threadId, (map.get(inter.threadId) ?? 0) + 1);
                      return map;
                  }, new Map<string, number>()),
              )
            : [];

    if (approvals.length === 0 && questions.length === 0 && childGroups.length === 0) return null;

    const handleDecide = async (
        interactionId: string,
        decision: "allow" | "deny" | "allow_session" | "allow_project",
    ) => {
        setBusyId(interactionId);
        await runAction(() =>
            client.threads.resolveInteraction({
                interactionId,
                decision,
            }),
        );
        setBusyId(undefined);
    };

    const jumpToChildThread = (childThreadId: string) => {
        const child = threads[childThreadId];
        const sid = sessionId ?? child?.sessionId;
        if (!sid) return;
        if (child?.role === "sidechat") {
            client.setSheetState(sid, { selectedSideChatId: childThreadId });
            client.openSheetPanel(sid, "side-chat");
        } else if (onOpenSubagents) {
            onOpenSubagents(childThreadId);
        } else {
            client.setSheetState(sid, { selectedSubagentId: childThreadId });
            client.openSheetPanel(sid, "subagents");
        }
    };

    return (
        <div className={styles.bannerStack} data-testid="interaction-bar">
            {childGroups.length > 0 && (
                <div className={styles.childPendingRow}>
                    {childGroups.map(([childThreadId, count]) => {
                        const child = threads[childThreadId];
                        const label =
                            child?.role === "sidechat"
                                ? t("Side Chat")
                                : child?.displayName || child?.segment || t("Subagents");
                        return (
                            <button
                                key={childThreadId}
                                type="button"
                                className={styles.childPendingPill}
                                data-testid="child-pending-jump"
                                onClick={() => jumpToChildThread(childThreadId)}
                            >
                                <ShieldAlertIcon size={13} className={styles.approvalIcon} />
                                <span>
                                    {label} · {t("{count} pending", { count })}
                                </span>
                                <ChevronRightIcon size={12} />
                            </button>
                        );
                    })}
                </div>
            )}

            {questions.map((q) => (
                <QuestionInteractionCard key={q.id} interaction={q} />
            ))}

            {approvals.length === 1 && (
                <ApprovalInteractionCard
                    interaction={approvals[0]!}
                    busy={busyId === approvals[0]!.id}
                    onDecide={(id, dec) => void handleDecide(id, dec)}
                />
            )}

            {approvals.length > 1 && (
                <div className={styles.approvalStackCard}>
                    <div className={styles.approvalStackHeader} data-testid="approval-stack-header">
                        <div className={styles.approvalStackMeta}>
                            <ShieldAlertIcon size={14} className={styles.approvalIcon} />
                            <span>
                                {t("{count} pending approvals", { count: approvals.length })}
                            </span>
                        </div>
                    </div>
                    <ApprovalInteractionCard
                        interaction={approvals[0]!}
                        busy={busyId === approvals[0]!.id}
                        onDecide={(id, dec) => void handleDecide(id, dec)}
                    />
                    <details className={styles.approvalStackMore}>
                        <summary className={styles.approvalStackToggle}>
                            <ChevronRightIcon size={12} className={styles.chevronRot} />
                            <span>{t("Show all ({count})", { count: approvals.length })}</span>
                        </summary>
                        <div className={styles.approvalStackList}>
                            {approvals.slice(1).map((a) => (
                                <ApprovalInteractionCard
                                    key={a.id}
                                    interaction={a}
                                    busy={busyId === a.id}
                                    onDecide={(id, dec) => void handleDecide(id, dec)}
                                />
                            ))}
                        </div>
                    </details>
                </div>
            )}
        </div>
    );
}
