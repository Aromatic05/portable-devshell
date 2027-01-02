import {
    selectThreadDraft,
    type TimelineTurnSegment,
} from "@portable-devshell/harness-client-runtime";
import type { PlanStep, Thread } from "@portable-devshell/harness-contracts";
import { useMemo, useRef, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import { compactPreview } from "../../lib/format.js";
import { focusComposerInput } from "../../lib/quote.js";
import styles from "../../styles/Chat.module.css";
import { CheckIcon, ListChecksIcon, PencilIcon, PlayIcon, ZapIcon } from "../ui/Icons.js";
import { Btn } from "../ui/Primitives.js";

const PLAN_DISPATCH_PROMPT = "Approved. Proceed to implement the plan.";
const MAX_VISIBLE_STEPS = 8;

export interface PlanApprovalCardProps {
    readonly thread: Thread | undefined;
    readonly lastSegment: TimelineTurnSegment | undefined;
    readonly hasPendingWork: boolean;
}

function extractSegmentPlan(seg: TimelineTurnSegment | undefined) {
    let steps: readonly PlanStep[] = [];
    let assistantText = "";
    let hasError = false;
    for (const block of seg?.blocks ?? []) {
        const items =
            block.kind === "item"
                ? [block.item]
                : block.kind === "process_group"
                  ? block.steps.flatMap((s) => (s.kind === "item" ? [s.item] : []))
                  : [];
        for (const item of items) {
            if (item.kind === "plan_update" && item.steps.length > 0) steps = item.steps;
            else if (item.kind === "assistant_message" && item.text.trim()) {
                assistantText = item.text.trim();
            } else if (item.kind === "error") hasError = true;
        }
    }
    return {
        steps,
        assistantText,
        hasError,
        allStepsDone: steps.length > 0 && steps.every((s) => s.status === "completed"),
        hasPlanContent: steps.length > 0 || assistantText.length > 0,
    };
}

export function PlanApprovalCard({ thread, lastSegment, hasPendingWork }: PlanApprovalCardProps) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const runAction = useRunAction();
    const [busy, setBusy] = useState<"workspace-auto" | "auto" | null>(null);
    const busyRef = useRef(false);

    const plan = useMemo(() => extractSegmentPlan(lastSegment), [lastSegment]);
    const profile = thread?.backing.kind === "owned" ? thread.backing.approvalProfile : undefined;
    const isPlanMode = profile === "plan";

    // Suppress a pre-existing non-plan historical turn when toggling into plan mode mid-thread.
    const [track, setTrack] = useState<{ threadId?: string; profile?: string; suppress?: string }>(
        () => ({ threadId: thread?.id, profile }),
    );
    let suppressedSegId = track.suppress;
    if (track.threadId !== thread?.id) {
        suppressedSegId = undefined;
        setTrack({ threadId: thread?.id, profile });
    } else if (track.profile !== profile) {
        const enteredPlan = Boolean(track.profile && track.profile !== "plan" && isPlanMode);
        suppressedSegId = enteredPlan && plan.steps.length === 0 ? lastSegment?.id : undefined;
        setTrack({ threadId: thread?.id, profile, suppress: suppressedSegId });
    } else if (suppressedSegId && lastSegment?.id !== suppressedSegId) {
        suppressedSegId = undefined;
        setTrack({ threadId: thread?.id, profile });
    }

    const validTurn =
        Boolean(thread && lastSegment && lastSegment.threadId === thread.id) &&
        lastSegment?.turn?.state === "completed" &&
        !lastSegment.turn.error &&
        lastSegment.id !== suppressedSegId;

    if (
        !thread ||
        !isPlanMode ||
        thread.status !== "idle" ||
        hasPendingWork ||
        !validTurn ||
        plan.hasError ||
        plan.allStepsDone ||
        !plan.hasPlanContent
    ) {
        return null;
    }

    const handleApprove = async (nextProfile: "workspace-auto" | "auto") => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(nextProfile);
        try {
            await runAction(async () => {
                await client.threads.setConfig({
                    threadId: thread.id,
                    approvalProfile: nextProfile,
                });
                await client.threads.send({ threadId: thread.id, prompt: PLAN_DISPATCH_PROMPT });
            });
        } finally {
            busyRef.current = false;
            setBusy(null);
        }
    };

    const handleRequestChanges = () => {
        const quoteText =
            plan.steps.length > 0
                ? plan.steps.map((s, idx) => `${idx + 1}. ${s.title}`).join("\n")
                : compactPreview(plan.assistantText, 360);
        client.setDraftQuote(thread.id, {
            itemId: `plan:${lastSegment!.id}`,
            source: t("Plan"),
            text: quoteText,
        });
        if (!selectThreadDraft(client.store.getState(), thread.id).text.trim()) {
            client.setDraftText(thread.id, `${t("Please revise the plan:")} `);
        }
        window.requestAnimationFrame(() => focusComposerInput(true));
    };

    const visibleSteps = plan.steps.slice(0, MAX_VISIBLE_STEPS);
    const hiddenCount = Math.max(0, plan.steps.length - visibleSteps.length);

    return (
        <section
            className={styles.planApprovalCard}
            data-testid="plan-approval-card"
            aria-label={t("Plan ready for review")}
        >
            <div className={styles.planApprovalHeader}>
                <span className={styles.planApprovalTitleRow}>
                    <ListChecksIcon size={14} className={styles.planApprovalIcon} />
                    <span className={styles.planApprovalTitle}>{t("Plan ready for review")}</span>
                </span>
                {plan.steps.length > 0 && (
                    <span className={styles.planApprovalCount}>
                        {t("{count} steps", { count: plan.steps.length })}
                    </span>
                )}
            </div>

            {visibleSteps.length > 0 ? (
                <ol className={styles.planApprovalSteps}>
                    {visibleSteps.map((step, idx) => (
                        <li
                            key={step.id ?? idx}
                            className={`${styles.planApprovalStep}${step.status === "completed" ? ` ${styles.processTaskStepDone}` : ""}`}
                        >
                            <span className={styles.planApprovalStepIndex}>
                                {step.status === "completed" ? (
                                    <CheckIcon size={11} />
                                ) : (
                                    `${idx + 1}.`
                                )}
                            </span>
                            <span className={styles.processTaskTitle}>{step.title}</span>
                        </li>
                    ))}
                    {hiddenCount > 0 && (
                        <li className={styles.planApprovalMore}>
                            {t("+{count} more steps", { count: hiddenCount })}
                        </li>
                    )}
                </ol>
            ) : (
                <p className={styles.planApprovalSummary}>
                    {compactPreview(plan.assistantText, 240)}
                </p>
            )}

            <div className={styles.planApprovalActions}>
                <Btn
                    size="sm"
                    variant="primary"
                    testId="plan-approve-implement-btn"
                    icon={<PlayIcon size={12} />}
                    disabled={busy !== null}
                    onClick={() => void handleApprove("workspace-auto")}
                >
                    {busy === "workspace-auto" ? t("Starting...") : t("Approve & Implement")}
                </Btn>
                <Btn
                    size="sm"
                    variant="secondary"
                    testId="plan-approve-auto-btn"
                    icon={<ZapIcon size={12} />}
                    disabled={busy !== null}
                    onClick={() => void handleApprove("auto")}
                >
                    {busy === "auto" ? t("Starting...") : t("Approve (Auto)")}
                </Btn>
                <Btn
                    size="sm"
                    variant="ghost"
                    testId="plan-request-changes-btn"
                    icon={<PencilIcon size={12} />}
                    disabled={busy !== null}
                    onClick={handleRequestChanges}
                >
                    {t("Request Changes")}
                </Btn>
            </div>
        </section>
    );
}
