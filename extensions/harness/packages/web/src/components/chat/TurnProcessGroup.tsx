import type { ProcessStep } from "@portable-devshell/harness-client-runtime";
import type {
    PlanStep,
    ToolCallItem,
    ToolResultItem,
    Turn,
} from "@portable-devshell/harness-contracts";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import {
    classifySemanticTool,
    formatElapsedDuration,
    summarizeToolGroupSemantic,
    type SemanticToolCategory,
} from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import { CheckIcon, ChevronRightIcon, ListChecksIcon } from "../ui/Icons.js";
import { HighlightText, Tag } from "../ui/Primitives.js";
import { MarkdownView } from "./MarkdownView.js";
import {
    CategoryIcon,
    ReasoningRowView,
    SemanticToolCallView,
    toolMatchesQuery,
} from "./SemanticToolCallView.js";
import { StepItemView } from "./StepItemView.js";

const SUBGROUP_VERB: Readonly<Record<SemanticToolCategory, readonly [string, string]>> = {
    shell: ["Ran {n} command", "Ran {n} commands"],
    file_read: ["Read {n} file", "Read {n} files"],
    search: ["Searched {n} time", "Searched {n} times"],
    file_edit: ["Edited {n} file", "Edited {n} files"],
    event_wait: ["Waited for {n} event", "Waited for {n} events"],
    trigger: ["Managed {n} trigger", "Managed {n} triggers"],
    channel: ["Sent {n} message", "Sent {n} messages"],
    other: ["Ran {n} action", "Ran {n} actions"],
};

type GroupedSegment =
    | {
          readonly kind: "tool_group";
          readonly id: string;
          readonly category: SemanticToolCategory;
          readonly entries: readonly {
              readonly call: ToolCallItem;
              readonly result?: ToolResultItem;
          }[];
      }
    | { readonly kind: "step"; readonly step: Extract<ProcessStep, { readonly kind: "item" }> };

function groupConsecutiveTools(steps: readonly ProcessStep[]): readonly GroupedSegment[] {
    const out: GroupedSegment[] = [];
    let bufCat: SemanticToolCategory | null = null;
    let buf: { readonly call: ToolCallItem; readonly result?: ToolResultItem }[] = [];
    const flush = () => {
        if (!buf.length || !bufCat) return;
        out.push({
            kind: "tool_group",
            id: `tg:${buf[0]!.call.id}`,
            category: bufCat,
            entries: buf,
        });
        bufCat = null;
        buf = [];
    };
    for (const step of steps) {
        if (step.kind === "tool") {
            const cat = classifySemanticTool(step.call.toolName);
            if (bufCat === cat) buf.push({ call: step.call, result: step.result });
            else {
                flush();
                bufCat = cat;
                buf = [{ call: step.call, result: step.result }];
            }
        } else {
            flush();
            out.push({ kind: "step", step });
        }
    }
    flush();
    return out;
}

function computeStepsElapsedMs(
    steps: readonly ProcessStep[],
    turn?: Turn,
    segmentStartMs?: number,
    isMultiSegmentTurn?: boolean,
): number | undefined {
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = 0;
    let toolDurSum = 0;
    for (const st of steps) {
        const iso = st.kind === "tool" ? st.call.createdAt : st.item.createdAt;
        const ts = iso ? Date.parse(iso) : Number.NaN;
        if (Number.isFinite(ts)) {
            if (ts < minTs) minTs = ts;
            if (ts > maxTs) maxTs = ts;
        }
        if (st.kind === "tool") {
            if (typeof st.call.durationMs === "number" && st.call.durationMs > 0)
                toolDurSum += st.call.durationMs;
            const rTs = st.result?.createdAt ? Date.parse(st.result.createdAt) : Number.NaN;
            if (Number.isFinite(rTs) && rTs > maxTs) maxTs = rTs;
        }
    }
    if (
        segmentStartMs !== undefined &&
        Number.isFinite(segmentStartMs) &&
        maxTs >= segmentStartMs
    ) {
        if (segmentStartMs < minTs) minTs = segmentStartMs;
    }
    if (Number.isFinite(minTs) && maxTs > minTs) return Math.max(maxTs - minTs, toolDurSum);
    if (toolDurSum > 0) return toolDurSum;
    if (!isMultiSegmentTurn) {
        if (typeof turn?.timing?.toolMs === "number" && turn.timing.toolMs > 0)
            return turn.timing.toolMs;
        if (typeof turn?.timing?.totalMs === "number" && turn.timing.totalMs > 0)
            return turn.timing.totalMs;
    }
    return undefined;
}

export function TasksSummaryRow({
    planSteps,
    findQuery,
}: {
    readonly planSteps: readonly PlanStep[];
    readonly findQuery?: string;
}) {
    const { t } = useI18n();
    const detailsRef = useRef<HTMLDetailsElement | null>(null);
    const done = planSteps.filter((s) => s.status === "completed").length;
    const hasActive = planSteps.some((s) => s.status === "in_progress" || s.status === "failed");
    const q = findQuery?.trim().toLowerCase();
    const matched = Boolean(q && planSteps.some((s) => s.title.toLowerCase().includes(q)));

    useEffect(() => {
        if (matched && detailsRef.current) detailsRef.current.open = true;
    }, [matched]);

    return (
        <details
            ref={detailsRef}
            open={hasActive || matched || undefined}
            className={styles.processTasksRow}
            data-testid="process-tasks-row"
        >
            <summary className={styles.processSummaryLine}>
                <span className={styles.processSummaryLineLeft}>
                    <ListChecksIcon size={13} className={styles.processSummaryIcon} />
                    <span className={styles.processSummaryLabel}>
                        {t("Tasks {done}/{total}", { done, total: planSteps.length })}
                    </span>
                </span>
                <span className={styles.processSummaryLineRight}>
                    <ChevronRightIcon size={12} className={styles.chevronRot} />
                </span>
            </summary>
            <ul className={styles.processTasksList} data-testid="process-tasks-list">
                {planSteps.map((s, idx) => (
                    <li
                        key={s.id ?? idx}
                        className={[
                            styles.processTaskStep,
                            s.status === "completed" ? styles.processTaskStepDone : "",
                            s.status === "failed" ? styles.processTaskStepFailed : "",
                        ]
                            .filter(Boolean)
                            .join(" ")}
                    >
                        <span className={styles.processTaskGlyph} aria-hidden="true">
                            {s.status === "completed" ? (
                                <CheckIcon size={11} />
                            ) : s.status === "in_progress" ? (
                                <span className={styles.thinkingPulseDot} />
                            ) : s.status === "failed" ? (
                                <span className={styles.processTaskBlockedMark}>!</span>
                            ) : (
                                <span className={styles.processTaskPendingDot} />
                            )}
                        </span>
                        <span className={styles.processTaskTitle}>
                            <HighlightText text={s.title} query={findQuery} />
                        </span>
                    </li>
                ))}
            </ul>
        </details>
    );
}

function ToolSubGroupView({
    groupId,
    category,
    entries,
    sessionId,
    isLatestActive,
    findQuery,
}: {
    readonly groupId: string;
    readonly category: SemanticToolCategory;
    readonly entries: readonly { readonly call: ToolCallItem; readonly result?: ToolResultItem }[];
    readonly sessionId: string;
    readonly isLatestActive: boolean;
    readonly findQuery?: string;
}) {
    const { t } = useI18n();
    const detailsRef = useRef<HTMLDetailsElement | null>(null);
    const running = entries.some((e) => e.call.status === "running");
    const failedCount = entries.filter(
        (e) => e.call.status === "failed" || Boolean(e.result?.isError),
    ).length;
    const matched = entries.some((e) => toolMatchesQuery(e.call, e.result, findQuery));
    const autoOpen = isLatestActive || running || failedCount > 0 || matched;

    useEffect(() => {
        if (autoOpen && detailsRef.current) detailsRef.current.open = true;
    }, [autoOpen]);

    const [one, many] = SUBGROUP_VERB[category];
    const label = t(entries.length === 1 ? one : many, { n: entries.length });

    return (
        <details
            ref={detailsRef}
            open={autoOpen || undefined}
            className={styles.toolSubgroup}
            data-subgroup-id={groupId}
            data-testid={`tool-subgroup-${category}`}
        >
            <summary className={styles.toolSubgroupToggle}>
                <span className={styles.toolSubgroupLeft}>
                    <CategoryIcon category={category} size={13} />
                    <span className={styles.toolSubgroupLabel}>{label}</span>
                    {running && <span className={styles.thinkingPulseDot} aria-hidden="true" />}
                    {failedCount > 0 && (
                        <Tag variant="rose">{t("{count} failed", { count: failedCount })}</Tag>
                    )}
                </span>
                <ChevronRightIcon size={12} className={styles.chevronRot} />
            </summary>
            <div className={styles.toolSubgroupBody}>
                {entries.map((entry) => (
                    <SemanticToolCallView
                        key={entry.call.id}
                        call={entry.call}
                        result={entry.result}
                        sessionId={sessionId}
                        defaultExpanded={
                            entry.call.status === "failed" || Boolean(entry.result?.isError)
                        }
                        findQuery={findQuery}
                    />
                ))}
            </div>
        </details>
    );
}

const DRIVER_START_PHASE_RE =
    /^(?:start(?:ing)?|launch(?:ing)?|spawn(?:ing)?|boot(?:ing)?|init(?:ializ(?:ing|e))?|open(?:ing)?|connect(?:ing)?_mcp|load(?:ing)?_session|resum(?:ing|e)|creat(?:ing|e)_session|attach(?:ing)?)/u;

export function formatPreReplyPhaseLabel(
    phase: string | undefined,
    driverLabel: string | undefined,
    t: (key: string, params?: Record<string, string | number>) => string,
): string {
    const norm = phase?.trim().toLowerCase() ?? "";
    if (norm && DRIVER_START_PHASE_RE.test(norm)) {
        return driverLabel ? t("Starting {driver}", { driver: driverLabel }) : t("Starting...");
    }
    return t("Waiting for model response");
}

export interface TurnProcessGroupProps {
    readonly id: string;
    readonly steps: readonly ProcessStep[];
    readonly toolCount: number;
    readonly isRunning: boolean;
    readonly phaseLabel?: string;
    readonly phaseDetail?: string;
    readonly turn?: Turn;
    readonly segmentStartMs?: number;
    readonly isMultiSegmentTurn?: boolean;
    readonly sessionId: string;
    readonly threadId: string;
    readonly streamingItemIds?: ReadonlySet<string>;
    readonly findQuery?: string;
}

export const TurnProcessGroup = memo(function TurnProcessGroup({
    id,
    steps,
    isRunning,
    phaseLabel,
    phaseDetail,
    turn,
    segmentStartMs,
    isMultiSegmentTurn,
    sessionId,
    threadId,
    streamingItemIds,
    findQuery,
}: TurnProcessGroupProps) {
    const { locale, t } = useI18n();

    const hasFailed = useMemo(
        () =>
            steps.some(
                (s) =>
                    s.kind === "tool" && (s.call.status === "failed" || Boolean(s.result?.isError)),
            ),
        [steps],
    );
    const hasFindMatch = useMemo(() => {
        const q = findQuery?.trim().toLowerCase();
        if (!q) return false;
        return steps.some((step) => {
            if (step.kind === "tool") return toolMatchesQuery(step.call, step.result, q);
            if ("text" in step.item && typeof step.item.text === "string")
                return step.item.text.toLowerCase().includes(q);
            if (step.item.kind === "tool_result" && step.item.output)
                return step.item.output.toLowerCase().includes(q);
            if (step.item.kind === "plan_update")
                return step.item.steps.some((ps) => ps.title.toLowerCase().includes(q));
            return false;
        });
    }, [steps, findQuery]);

    const hasSteps = steps.length > 0;
    const [open, setOpen] = useState((isRunning && hasSteps) || hasFailed || hasFindMatch);
    const prevRunningRef = useRef(isRunning);
    const startedAtRef = useRef<number>(
        isRunning && segmentStartMs !== undefined && Number.isFinite(segmentStartMs)
            ? segmentStartMs
            : Date.now(),
    );
    const elapsedRef = useRef<HTMLSpanElement | null>(null);

    useEffect(() => {
        const prev = prevRunningRef.current;
        prevRunningRef.current = isRunning;
        if (isRunning && !prev && hasSteps) {
            startedAtRef.current =
                segmentStartMs !== undefined && Number.isFinite(segmentStartMs)
                    ? segmentStartMs
                    : Date.now();
            setOpen(true);
        } else if (hasFindMatch || hasFailed) {
            setOpen(true);
        } else if (!isRunning && prev && !hasFailed && !hasFindMatch) {
            setOpen(false);
        }
    }, [isRunning, hasSteps, hasFailed, hasFindMatch, segmentStartMs]);

    useEffect(() => {
        if (!isRunning) return undefined;
        const tick = () => {
            if (!elapsedRef.current) return;
            const ms = Date.now() - startedAtRef.current;
            elapsedRef.current.textContent =
                ms >= 1000 ? ` ${formatElapsedDuration(ms, { live: true })}` : "";
        };
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [isRunning]);

    const grouped = useMemo(() => groupConsecutiveTools(steps), [steps]);
    const toolCalls = useMemo(
        () =>
            steps
                .filter(
                    (s): s is Extract<ProcessStep, { readonly kind: "tool" }> => s.kind === "tool",
                )
                .map((s) => s.call),
        [steps],
    );
    const semanticSummary = useMemo(
        () => summarizeToolGroupSemantic(toolCalls, locale),
        [toolCalls, locale],
    );
    const elapsedMs = useMemo(
        () => computeStepsElapsedMs(steps, turn, segmentStartMs, isMultiSegmentTurn),
        [steps, turn, segmentStartMs, isMultiSegmentTurn],
    );
    const elapsedText = elapsedMs !== undefined ? formatElapsedDuration(elapsedMs) : undefined;
    const lastToolIdx = grouped.reduce(
        (acc, seg, idx) => (seg.kind === "tool_group" ? idx : acc),
        -1,
    );

    const headerLabel = isRunning
        ? semanticSummary || phaseLabel || t("Working")
        : elapsedText
          ? locale === "zh"
              ? `耗时 ${elapsedText}`
              : `Worked for ${elapsedText}`
          : semanticSummary || t("{count} steps", { count: steps.length });

    return (
        <div className={styles.processGroup} data-testid="turn-work-group" data-group-id={id}>
            <button
                type="button"
                className={`${styles.processHeader}${isRunning ? ` ${styles.processHeaderLive}` : ""}`}
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
                title={semanticSummary || headerLabel}
            >
                <span className={styles.processHeaderPrimary}>
                    {isRunning && <span className={styles.pulseDot} aria-hidden="true" />}
                    <span className={styles.processSummaryText}>
                        {headerLabel}
                        {isRunning && <span ref={elapsedRef} />}
                    </span>
                    <ChevronRightIcon
                        size={13}
                        className={`${styles.chevronRot}${open ? ` ${styles.chevronRotOpen}` : ""}`}
                    />
                </span>
            </button>
            <div
                className={`${styles.accordionPanel}${open ? ` ${styles.accordionPanelOpen}` : ""}`}
            >
                <div className={styles.accordionPanelInner}>
                    {open && (
                        <div className={styles.turnProcessBody}>
                            {grouped.length === 0 ? (
                                <div className={styles.processPhaseDetail}>
                                    {phaseDetail ? `${phaseDetail} · ${headerLabel}` : headerLabel}
                                </div>
                            ) : (
                                grouped.map((seg, idx) => {
                                    if (seg.kind === "tool_group") {
                                        if (seg.entries.length === 1) {
                                            const only = seg.entries[0]!;
                                            return (
                                                <SemanticToolCallView
                                                    key={only.call.id}
                                                    call={only.call}
                                                    result={only.result}
                                                    sessionId={sessionId}
                                                    defaultExpanded={
                                                        only.call.status === "failed" ||
                                                        Boolean(only.result?.isError)
                                                    }
                                                    findQuery={findQuery}
                                                />
                                            );
                                        }
                                        return (
                                            <ToolSubGroupView
                                                key={seg.id}
                                                groupId={seg.id}
                                                category={seg.category}
                                                entries={seg.entries}
                                                sessionId={sessionId}
                                                isLatestActive={isRunning && idx === lastToolIdx}
                                                findQuery={findQuery}
                                            />
                                        );
                                    }
                                    const { item } = seg.step;
                                    if (item.kind === "reasoning") {
                                        return (
                                            <ReasoningRowView
                                                key={item.id}
                                                item={item}
                                                isStreaming={Boolean(
                                                    streamingItemIds?.has(item.id),
                                                )}
                                                sessionId={sessionId}
                                                findQuery={findQuery}
                                            />
                                        );
                                    }
                                    if (item.kind === "plan_update") {
                                        return (
                                            <TasksSummaryRow
                                                key={item.id}
                                                planSteps={item.steps}
                                                findQuery={findQuery}
                                            />
                                        );
                                    }
                                    if (item.kind === "assistant_message") {
                                        return (
                                            <div
                                                key={item.id}
                                                className={styles.processCommentary}
                                                data-item-id={item.id}
                                                data-testid="process-commentary"
                                            >
                                                <MarkdownView
                                                    content={item.text}
                                                    findQuery={findQuery}
                                                    sessionId={sessionId}
                                                    compact
                                                />
                                                {streamingItemIds?.has(item.id) && (
                                                    <span
                                                        className={styles.streamingCursor}
                                                        aria-label="Streaming commentary"
                                                    />
                                                )}
                                            </div>
                                        );
                                    }
                                    return (
                                        <StepItemView
                                            key={item.id || idx}
                                            item={item}
                                            sessionId={sessionId}
                                            threadId={threadId}
                                            findQuery={findQuery}
                                        />
                                    );
                                })
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
});
