import type { SubagentNode } from "@portable-devshell/harness-client-runtime";
import type { Thread } from "@portable-devshell/harness-contracts";

import { useI18n } from "../../context/HarnessContext.js";
import { classifySemanticTool, stripToolPrefix } from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import { ChevronRightIcon } from "../ui/Icons.js";

export interface TranscriptWaitingBarProps {
    readonly thread?: Thread;
    readonly isCompacting: boolean;
    readonly subagents: readonly SubagentNode[];
    readonly activeTaskLabel?: string;
    readonly hasInlineInteraction?: boolean;
    readonly onOpenSubagents?: (subagentId?: string) => void;
}

function collectRunningSubagents(
    nodes: readonly SubagentNode[],
    out: SubagentNode[] = [],
): SubagentNode[] {
    for (const node of nodes) {
        if (node.thread.status === "running" || node.thread.status === "waiting") out.push(node);
        collectRunningSubagents(node.children, out);
    }
    return out;
}

export function TranscriptWaitingBar({
    thread,
    isCompacting,
    subagents,
    activeTaskLabel,
    hasInlineInteraction = false,
    onOpenSubagents,
}: TranscriptWaitingBarProps) {
    const { t } = useI18n();
    const runningSubs = collectRunningSubagents(subagents);
    const waitingApproval = thread?.status === "waiting" && !hasInlineInteraction;
    const taskLabel =
        activeTaskLabel ||
        (thread?.activeTool && classifySemanticTool(thread.activeTool) === "event_wait"
            ? stripToolPrefix(thread.activeTool)
            : undefined);

    if (!isCompacting && !waitingApproval && !taskLabel && runningSubs.length === 0) return null;

    const parts: string[] = [];
    if (isCompacting) parts.push(t("compacting"));
    if (waitingApproval) parts.push(t("Waiting for approval"));
    if (taskLabel) parts.push(t("Waiting for task {label}", { label: taskLabel }));
    if (runningSubs.length > 0) {
        const names = runningSubs
            .slice(0, 2)
            .map((n) => n.thread.displayName || n.thread.segment)
            .filter(Boolean)
            .join(", ");
        const extra = runningSubs.length > 2 ? ` +${runningSubs.length - 2}` : "";
        parts.push(
            names
                ? t("Waiting for subagent {names}", { names: `${names}${extra}` })
                : t("Subagents running ({count})", { count: runningSubs.length }),
        );
    }

    const clickable = runningSubs.length > 0 && typeof onOpenSubagents === "function";
    const isAmber = runningSubs.length > 0 || waitingApproval || Boolean(taskLabel);
    const cls = [
        styles.waitingBar,
        isAmber ? styles.waitingBarAmber : "",
        clickable ? styles.waitingBarClickable : "",
    ]
        .filter(Boolean)
        .join(" ");

    const content = (
        <>
            <span
                className={
                    isAmber ? `${styles.pulseDot} ${styles.waitingDotAmber}` : styles.pulseDot
                }
                aria-hidden="true"
            />
            <span className={styles.waitingBarText}>{parts.join(" · ")}</span>
            {clickable && <ChevronRightIcon size={12} className={styles.waitingBarChev} />}
        </>
    );

    return clickable ? (
        <button
            type="button"
            className={cls}
            data-testid="transcript-waiting-bar"
            role="status"
            aria-live="polite"
            onClick={() => onOpenSubagents!(runningSubs[0]?.thread.id)}
        >
            {content}
        </button>
    ) : (
        <div className={cls} data-testid="transcript-waiting-bar" role="status" aria-live="polite">
            {content}
        </div>
    );
}
