import type * as C from "@portable-devshell/harness-contracts";
import { useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent } from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { Btn, Tag, useAsyncAction } from "../ui/Primitives.js";

export interface AnswerQuestionPayload {
    readonly questionId: string;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
    readonly attachments?: readonly C.AttachmentRecord[];
    readonly cancelled?: boolean;
}
export interface QuestionBannerProps {
    pendingQuestions: readonly C.UserQuestionRecord[];
    onAnswerQuestion: (payload: AnswerQuestionPayload) => Promise<void>;
    onUploadAttachment?: (input: {
        name: string;
        mimeType: string;
        dataBase64: string;
    }) => Promise<C.AttachmentRecord>;
}

interface QuestionDraft {
    selIds: readonly string[];
    reply: string;
    attachments: readonly C.AttachmentRecord[];
}

const draftCache = new Map<string, QuestionDraft>();
const getDraft = (id: string): QuestionDraft =>
    draftCache.get(id) ?? { selIds: [], reply: "", attachments: [] };
const setDraft = (id: string, next: QuestionDraft) =>
    !next.selIds.length && !next.reply && !next.attachments.length
        ? draftCache.delete(id)
        : draftCache.set(id, next);

const toBase64 = (file: File): Promise<string> =>
    new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => {
            const s = typeof r.result === "string" ? r.result : "";
            res(s.slice(s.indexOf(",") + 1));
        };
        r.onerror = () => rej(new Error(`Failed to read "${file.name}"`));
        r.readAsDataURL(file);
    });

function QuestionCard({
    question: q,
    onAnswer,
    onUploadAttachment,
}: {
    question: C.UserQuestionRecord;
    onAnswer: (p: AnswerQuestionPayload) => Promise<void>;
    onUploadAttachment?: QuestionBannerProps["onUploadAttachment"];
}) {
    const { t } = useI18n();
    const [d, setD] = useState<QuestionDraft>(() => getDraft(q.id));
    const [uploading, setUploading] = useState(false);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const { busy, run } = useAsyncAction();

    const patchDraft = (u: Partial<QuestionDraft> | ((p: QuestionDraft) => QuestionDraft)) =>
        setD((prev) => {
            const next = typeof u === "function" ? u(prev) : { ...prev, ...u };
            setDraft(q.id, next);
            return next;
        });

    const opts = q.options ?? [],
        multi = q.multiSelect === true,
        freeText = q.allowFreeText !== false || !opts.length;

    const upload = async (files: File[]) => {
        if (!onUploadAttachment || !files.length) return;
        setUploading(true);
        try {
            const added = await Promise.all(
                files.map(async (f) =>
                    onUploadAttachment({
                        name: f.name || "attachment",
                        mimeType: f.type || "application/octet-stream",
                        dataBase64: await toBase64(f),
                    }),
                ),
            );
            patchDraft((p) => ({ ...p, attachments: [...p.attachments, ...added] }));
        } finally {
            setUploading(false);
        }
    };

    const send = (payload: AnswerQuestionPayload) => {
        if (!busy)
            void run(async () => {
                await onAnswer(payload);
                draftCache.delete(q.id);
            });
    };
    const clickOpt = (id: string) => {
        if (busy) return;
        if (multi)
            patchDraft((p) => ({
                ...p,
                selIds: p.selIds.includes(id)
                    ? p.selIds.filter((x) => x !== id)
                    : [...p.selIds, id],
            }));
        else send({ questionId: q.id, selectedOptionIds: [id] });
    };
    const submit = (e: FormEvent) => {
        e.preventDefault();
        const t = d.reply.trim(),
            atts = d.attachments.length ? d.attachments : undefined;
        if ((multi && d.selIds.length) || t || atts)
            send({
                questionId: q.id,
                ...(multi && d.selIds.length ? { selectedOptionIds: d.selIds } : {}),
                ...(t ? { answer: t } : {}),
                ...(atts ? { attachments: atts } : {}),
            });
    };
    const canSubmit =
        (multi && d.selIds.length > 0) || d.reply.trim().length > 0 || d.attachments.length > 0;

    return (
        <div
            className="banner-card banner-card--question"
            data-testid="question-banner"
            data-question-id={q.id}
            role="region"
            aria-label={q.header ?? t("Question from agent")}
        >
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <Ic.MessageSquareIcon
                        size={15}
                        style={{ color: "var(--accent-blue-text)", flexShrink: 0 }}
                    />
                    <span className="question-banner-header" dir="auto">
                        {q.header ?? t("Question")}
                    </span>
                    {multi && <Tag variant="blue">{t("Multi-select")}</Tag>}
                </div>
                <div className="banner-card-actions">
                    <Btn
                        variant="ghost"
                        disabled={busy}
                        aria-label={t("Cancel question")}
                        icon={<Ic.XIcon size={12} />}
                        onClick={() => send({ questionId: q.id, cancelled: true })}
                    >
                        {t("Dismiss")}
                    </Btn>
                </div>
            </div>
            <div className="question-banner-prompt" dir="auto">
                {q.prompt}
            </div>
            {opts.length > 0 && (
                <div
                    className="question-options-list"
                    role={multi ? "group" : undefined}
                    aria-label={t("Answer options")}
                >
                    {opts.map((o) => {
                        const checked = d.selIds.includes(o.id);
                        return (
                            <button
                                key={o.id}
                                type="button"
                                className={`question-option-pill${checked ? " question-option-pill--selected" : ""}`}
                                disabled={busy}
                                aria-pressed={multi ? checked : undefined}
                                onClick={() => clickOpt(o.id)}
                            >
                                {multi && (
                                    <span
                                        className={`question-option-check${checked ? " question-option-check--checked" : ""}`}
                                        aria-hidden="true"
                                    >
                                        {checked && <Ic.CheckIcon size={10} />}
                                    </span>
                                )}
                                <span className="question-option-body">
                                    <span className="question-option-label" dir="auto">
                                        {o.label}
                                    </span>
                                    {o.description && (
                                        <span className="question-option-desc" dir="auto">
                                            {o.description}
                                        </span>
                                    )}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}
            {d.attachments.length > 0 && (
                <div className="composer-attachments">
                    {d.attachments.map((a) => (
                        <span key={a.id} className="attachment-chip">
                            <Ic.PaperclipIcon size={11} />
                            <span className="attachment-name mono">{a.name}</span>
                            <button
                                type="button"
                                className="attachment-chip-remove"
                                aria-label={`Remove ${a.name}`}
                                onClick={() =>
                                    patchDraft((p) => ({
                                        ...p,
                                        attachments: p.attachments.filter((x) => x.id !== a.id),
                                    }))
                                }
                            >
                                <Ic.XIcon size={10} />
                            </button>
                        </span>
                    ))}
                </div>
            )}
            {(freeText || multi) && (
                <form className="question-reply-row" onSubmit={submit}>
                    {freeText && (
                        <Input
                            type="text"
                            className="question-reply-input"
                            aria-label={t("Reply to agent question")}
                            placeholder={
                                opts.length
                                    ? t("Or type a custom reply…")
                                    : t("Type your reply and press Enter…")
                            }
                            value={d.reply}
                            disabled={busy}
                            onChange={(e) => patchDraft({ reply: e.target.value })}
                            onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
                                if (!onUploadAttachment || busy) return;
                                const files = Array.from(e.clipboardData.items ?? [])
                                    .filter((i) => i.kind === "file")
                                    .map((i) => i.getAsFile())
                                    .filter((f): f is File => f !== null);
                                if (files.length) {
                                    e.preventDefault();
                                    void upload(files);
                                }
                            }}
                        />
                    )}
                    <div className="question-reply-actions">
                        {onUploadAttachment && freeText && (
                            <>
                                <input
                                    ref={fileRef}
                                    type="file"
                                    multiple
                                    style={{ display: "none" }}
                                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                                        if (e.target.files?.length) {
                                            void upload(Array.from(e.target.files));
                                            e.target.value = "";
                                        }
                                    }}
                                />
                                <Btn
                                    variant="ghost"
                                    disabled={busy || uploading}
                                    aria-label={t("Attach file to answer")}
                                    icon={<Ic.PaperclipIcon size={12} />}
                                    onClick={() => fileRef.current?.click()}
                                />
                            </>
                        )}
                        <Btn
                            variant="primary"
                            type="submit"
                            disabled={busy || !canSubmit}
                            icon={<Ic.SendIcon size={11} />}
                        >
                            {t("Submit")}
                        </Btn>
                    </div>
                </form>
            )}
        </div>
    );
}

export function QuestionBanner({
    pendingQuestions,
    onAnswerQuestion,
    onUploadAttachment,
}: QuestionBannerProps) {
    if (!pendingQuestions.length) return null;
    return (
        <div className="banner-stack question-banner-stack">
            {pendingQuestions.map((q) => (
                <QuestionCard
                    key={q.id}
                    question={q}
                    onAnswer={onAnswerQuestion}
                    onUploadAttachment={onUploadAttachment}
                />
            ))}
        </div>
    );
}
