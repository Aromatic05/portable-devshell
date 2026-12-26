import type { UserQuestionRecord } from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { Btn, Tag, useAsyncAction } from "../ui/Primitives.js";

export interface AnswerQuestionPayload {
    readonly questionId: string;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
    readonly cancelled?: boolean;
}
export interface QuestionBannerProps {
    pendingQuestions: readonly UserQuestionRecord[];
    onAnswerQuestion: (payload: AnswerQuestionPayload) => Promise<void>;
}

function QuestionCard({
    question: q,
    onAnswer,
}: {
    question: UserQuestionRecord;
    onAnswer: (p: AnswerQuestionPayload) => Promise<void>;
}) {
    const [selIds, setSelIds] = useState<readonly string[]>([]);
    const [reply, setReply] = useState("");
    const { busy, run } = useAsyncAction();

    const opts = q.options ?? [];
    const multi = q.multiSelect === true;
    const freeText = q.allowFreeText !== false || !opts.length;

    const send = (payload: AnswerQuestionPayload) => {
        if (!busy) void run(() => onAnswer(payload));
    };
    const clickOpt = (id: string) => {
        if (busy) return;
        if (multi) setSelIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
        else void send({ questionId: q.id, selectedOptionIds: [id] });
    };
    const submit = (e: FormEvent) => {
        e.preventDefault();
        const t = reply.trim();
        if (multi) {
            if (selIds.length || t)
                void send({
                    questionId: q.id,
                    ...(selIds.length ? { selectedOptionIds: selIds } : {}),
                    ...(t ? { answer: t } : {}),
                });
        } else if (t) void send({ questionId: q.id, answer: t });
    };
    const canSubmit = multi
        ? selIds.length > 0 || reply.trim().length > 0
        : reply.trim().length > 0;

    return (
        <div
            className="banner-card banner-card--question"
            data-testid="question-banner"
            data-question-id={q.id}
            role="region"
            aria-label={q.header ?? "Question from agent"}
        >
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <Ic.MessageSquareIcon
                        size={15}
                        style={{ color: "var(--accent-blue-text)", flexShrink: 0 }}
                    />
                    <span className="question-banner-header" dir="auto">
                        {q.header ?? "Question"}
                    </span>
                    {multi && <Tag variant="blue">Multi-select</Tag>}
                </div>
                <div className="banner-card-actions">
                    <Btn
                        variant="ghost"
                        disabled={busy}
                        aria-label="Cancel question"
                        icon={<Ic.XIcon size={12} />}
                        onClick={() => send({ questionId: q.id, cancelled: true })}
                    >
                        Dismiss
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
                    aria-label="Answer options"
                >
                    {opts.map((o) => {
                        const checked = selIds.includes(o.id);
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
            {(freeText || multi) && (
                <form className="question-reply-row" onSubmit={submit}>
                    {freeText && (
                        <Input
                            type="text"
                            className="question-reply-input"
                            aria-label="Reply to agent question"
                            placeholder={
                                opts.length
                                    ? "Or type a custom reply…"
                                    : "Type your reply and press Enter…"
                            }
                            value={reply}
                            disabled={busy}
                            onChange={(e) => setReply(e.target.value)}
                        />
                    )}
                    <div className="question-reply-actions">
                        <Btn
                            variant="primary"
                            type="submit"
                            disabled={busy || !canSubmit}
                            icon={<Ic.SendIcon size={11} />}
                        >
                            Submit
                        </Btn>
                    </div>
                </form>
            )}
        </div>
    );
}

export function QuestionBanner({ pendingQuestions, onAnswerQuestion }: QuestionBannerProps) {
    if (!pendingQuestions.length) return null;
    return (
        <div className="banner-stack question-banner-stack">
            {pendingQuestions.map((q) => (
                <QuestionCard key={q.id} question={q} onAnswer={onAnswerQuestion} />
            ))}
        </div>
    );
}
