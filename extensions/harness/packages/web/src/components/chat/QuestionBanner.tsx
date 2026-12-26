import type { UserQuestionRecord } from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import "../../styles/composer.css";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { CheckIcon, MessageSquareIcon, SendIcon, XIcon } from "../ui/Icons.js";
import { Input } from "../ui/Input.js";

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
    question,
    onAnswer,
}: {
    question: UserQuestionRecord;
    onAnswer: (payload: AnswerQuestionPayload) => Promise<void>;
}) {
    const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
    const [replyText, setReplyText] = useState("");
    const [busy, setBusy] = useState(false);

    const options = question.options ?? [];
    const hasOptions = options.length > 0;
    const isMultiSelect = question.multiSelect === true;
    const showFreeText = question.allowFreeText !== false || !hasOptions;

    const submitPayload = async (payload: AnswerQuestionPayload): Promise<void> => {
        if (busy) {
            return;
        }
        setBusy(true);
        try {
            await onAnswer(payload);
        } finally {
            setBusy(false);
        }
    };

    const handleOptionClick = (optionId: string): void => {
        if (busy) {
            return;
        }
        if (isMultiSelect) {
            setSelectedIds((prev) =>
                prev.includes(optionId)
                    ? prev.filter((id) => id !== optionId)
                    : [...prev, optionId],
            );
            return;
        }
        void submitPayload({
            questionId: question.id,
            selectedOptionIds: [optionId],
        });
    };

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const trimmed = replyText.trim();
        if (isMultiSelect) {
            if (selectedIds.length === 0 && trimmed.length === 0) {
                return;
            }
            void submitPayload({
                questionId: question.id,
                ...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
                ...(trimmed.length > 0 ? { answer: trimmed } : {}),
            });
            return;
        }
        if (trimmed.length === 0) {
            return;
        }
        void submitPayload({
            questionId: question.id,
            answer: trimmed,
        });
    };

    const handleCancel = (): void => {
        void submitPayload({
            questionId: question.id,
            cancelled: true,
        });
    };

    const canSubmit = isMultiSelect
        ? selectedIds.length > 0 || replyText.trim().length > 0
        : replyText.trim().length > 0;

    return (
        <div
            className="banner-card banner-card--question"
            data-testid="question-banner"
            data-question-id={question.id}
            role="region"
            aria-label={question.header ?? "Question from agent"}
        >
            <div className="banner-card-top">
                <div className="banner-card-meta">
                    <MessageSquareIcon
                        size={15}
                        style={{ color: "var(--accent-blue-text)", flexShrink: 0 }}
                    />
                    <span className="question-banner-header" dir="auto">
                        {question.header ?? "Question"}
                    </span>
                    {isMultiSelect ? (
                        <Badge variant="blue" size="xs">
                            Multi-select
                        </Badge>
                    ) : null}
                </div>

                <div className="banner-card-actions">
                    <Button
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        aria-label="Cancel question"
                        onClick={handleCancel}
                    >
                        <XIcon size={12} />
                        <span>Dismiss</span>
                    </Button>
                </div>
            </div>

            <div className="question-banner-prompt" dir="auto">
                {question.prompt}
            </div>

            {hasOptions ? (
                <div
                    className="question-options-list"
                    role={isMultiSelect ? "group" : undefined}
                    aria-label="Answer options"
                >
                    {options.map((option) => {
                        const checked = selectedIds.includes(option.id);
                        return (
                            <button
                                key={option.id}
                                type="button"
                                className={`question-option-pill${checked ? " question-option-pill--selected" : ""}`}
                                disabled={busy}
                                aria-pressed={isMultiSelect ? checked : undefined}
                                onClick={() => handleOptionClick(option.id)}
                            >
                                {isMultiSelect ? (
                                    <span
                                        className={`question-option-check${checked ? " question-option-check--checked" : ""}`}
                                        aria-hidden="true"
                                    >
                                        {checked ? <CheckIcon size={10} /> : null}
                                    </span>
                                ) : null}
                                <span className="question-option-body">
                                    <span className="question-option-label" dir="auto">
                                        {option.label}
                                    </span>
                                    {option.description !== undefined &&
                                    option.description.length > 0 ? (
                                        <span className="question-option-desc" dir="auto">
                                            {option.description}
                                        </span>
                                    ) : null}
                                </span>
                            </button>
                        );
                    })}
                </div>
            ) : null}

            {showFreeText || isMultiSelect ? (
                <form className="question-reply-row" onSubmit={handleSubmit}>
                    {showFreeText ? (
                        <Input
                            type="text"
                            className="question-reply-input"
                            aria-label="Reply to agent question"
                            placeholder={
                                hasOptions
                                    ? "Or type a custom reply…"
                                    : "Type your reply and press Enter…"
                            }
                            value={replyText}
                            disabled={busy}
                            onChange={(e) => setReplyText(e.target.value)}
                        />
                    ) : null}
                    <div className="question-reply-actions">
                        <Button
                            type="submit"
                            variant="primary"
                            size="xs"
                            disabled={busy || !canSubmit}
                        >
                            <SendIcon size={11} />
                            <span>Submit</span>
                        </Button>
                    </div>
                </form>
            ) : null}
        </div>
    );
}

export function QuestionBanner({ pendingQuestions, onAnswerQuestion }: QuestionBannerProps) {
    if (pendingQuestions.length === 0) {
        return null;
    }
    return (
        <div className="banner-stack question-banner-stack">
            {pendingQuestions.map((question) => (
                <QuestionCard key={question.id} question={question} onAnswer={onAnswerQuestion} />
            ))}
        </div>
    );
}
