import type * as C from "@portable-devshell/harness-contracts";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Tag } from "../../ui/Primitives.js";
import { MarkdownView } from "../MarkdownView.js";
import { SemanticToolCallView } from "./SemanticToolCallView.js";
import { StepItemView } from "./StepItemView.js";
import { PLAN_STATUS_LABELS } from "./ToolFormatters.js";
import { CategoryIcon, ReasoningRowView } from "./ToolRow.js";

function TasksSummaryRow({ planSteps }: { planSteps: readonly C.ThreadPlanStep[] }) {
    const { t } = useI18n();
    const [expanded, setExpanded] = useState(() =>
        planSteps.some((s) => s.status === "in_progress" || s.status === "blocked"),
    );
    const done = planSteps.filter((s) => s.status === "done").length;
    return (
        <div className="process-tasks-row" data-testid="process-tasks-row">
            <button
                type="button"
                className="process-summary-line"
                aria-expanded={expanded}
                onClick={() => setExpanded((p) => !p)}
            >
                <span className="process-summary-line-left">
                    <Ic.ListChecksIcon size={13} className="process-summary-icon" />
                    <span className="process-summary-label tabular-nums">
                        {t("Tasks {done}/{total}", { done, total: planSteps.length })}
                    </span>
                </span>
                <span className="process-summary-line-right">
                    <Ic.ChevronRightIcon
                        size={12}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>
            {expanded && (
                <ul className="process-tasks-list" data-testid="process-tasks-list">
                    {planSteps.map((s) => (
                        <li
                            key={s.id}
                            className={`process-task-step process-task-step--${s.status}`}
                        >
                            <span
                                className="process-task-glyph"
                                aria-label={t(PLAN_STATUS_LABELS[s.status] ?? s.status)}
                            >
                                {s.status === "done" ? (
                                    <Ic.CheckIcon size={11} />
                                ) : s.status === "in_progress" ? (
                                    <span className="thinking-pulse-dot" aria-hidden="true" />
                                ) : s.status === "blocked" ? (
                                    <span className="process-task-blocked-mark" aria-hidden="true">
                                        !
                                    </span>
                                ) : (
                                    <span className="process-task-pending-dot" aria-hidden="true" />
                                )}
                            </span>
                            <span className="process-task-title">{s.title}</span>
                            {s.detail?.trim() && (
                                <span className="process-task-detail">{s.detail}</span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

function ToolSubGroupView(p: {
    groupId: string;
    category: Fmt.SemanticToolKind;
    label: string;
    items: readonly C.ToolCallStepItem[];
    isLatestActive: boolean;
    highlightedItemId?: string;
    onOpenFile?: (path: string, line?: number) => void;
    onLoadFullItem?: (threadId: string, itemId: string) => Promise<C.StepItem | undefined>;
}) {
    const { t } = useI18n();
    const running = p.items.some((i) => i.status === "running");
    const failedCount = p.items.filter((i) => i.status === "failed").length;
    const auto =
        p.isLatestActive ||
        running ||
        failedCount > 0 ||
        (p.highlightedItemId !== undefined && p.items.some((i) => i.id === p.highlightedItemId));
    const [expanded, setExpanded] = useState(auto);
    const prevAuto = useRef(auto);
    useEffect(() => {
        if (auto && !prevAuto.current) setExpanded(true);
        prevAuto.current = auto;
    }, [auto]);

    return (
        <div
            className={`tool-subgroup${failedCount > 0 ? " tool-subgroup--failed" : ""}`}
            data-subgroup-id={p.groupId}
            data-testid={`tool-subgroup-${p.category}`}
        >
            <button
                type="button"
                className="tool-subgroup-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((x) => !x)}
            >
                <span className="tool-subgroup-left">
                    {p.category === "shell" ? (
                        <span className="tool-shell-prompt-glyph" aria-hidden="true">
                            &gt;_
                        </span>
                    ) : (
                        <CategoryIcon category={p.category} size={13} />
                    )}
                    <span className="tool-subgroup-label">{p.label}</span>
                    {running && <span className="thinking-pulse-dot" aria-hidden="true" />}
                    {failedCount > 0 && (
                        <Tag variant="rose">{t("{count} failed", { count: failedCount })}</Tag>
                    )}
                </span>
                <Ic.ChevronRightIcon
                    size={12}
                    className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                />
            </button>
            {expanded && (
                <div className="tool-subgroup-body">
                    {p.items.map((ti) => (
                        <SemanticToolCallView
                            key={ti.id}
                            item={ti}
                            defaultExpanded={
                                p.highlightedItemId === ti.id || ti.status === "failed"
                            }
                            highlighted={p.highlightedItemId === ti.id}
                            onOpenFile={p.onOpenFile}
                            onLoadFullItem={p.onLoadFullItem}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

export interface TurnProcessGroupProps {
    groupId: string;
    items: readonly C.StepItem[];
    isLive: boolean;
    turn?: C.TurnRecord;
    planSteps?: readonly C.ThreadPlanStep[];
    toolCallVisibility?: C.ToolCallVisibility;
    timestampFormat?: C.TimestampFormatMode;
    forceExpanded?: boolean;
    highlightedItemId?: string;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
    onLoadFullItem?: (threadId: string, itemId: string) => Promise<C.StepItem | undefined>;
}
export type TurnWorkGroupProps = TurnProcessGroupProps;
export type TurnFoldProps = TurnProcessGroupProps;

export const TurnProcessGroup = memo(function TurnProcessGroup(p: TurnProcessGroupProps) {
    const { locale } = useI18n();
    const { toolCallVisibility = "showAll", timestampFormat = "locale", forceExpanded = false } = p;
    const visibleItems = useMemo(
        () =>
            toolCallVisibility === "showAll"
                ? p.items
                : p.items.filter((e) =>
                      toolCallVisibility === "hideSuccessful"
                          ? !(e.kind === "tool_call" && e.status === "completed")
                          : toolCallVisibility === "hideAll" && e.kind !== "tool_call",
                  ),
        [p.items, toolCallVisibility],
    );

    const hasFailed = visibleItems.some((i) => i.kind === "tool_call" && i.status === "failed");
    const isActive = p.isLive || Fmt.isTurnActivelyRunning(p.turn);
    const [manualExp, setManualExp] = useState(isActive || hasFailed);
    const prevRef = useRef({ active: isActive, failed: hasFailed });
    const summaryRef = useRef<HTMLSpanElement | null>(null);
    const liveDataRef = useRef({ items: visibleItems, turn: p.turn });
    liveDataRef.current = { items: visibleItems, turn: p.turn };

    useEffect(() => {
        const prev = prevRef.current;
        prevRef.current = { active: isActive, failed: hasFailed };
        if ((isActive && !prev.active) || (hasFailed && !prev.failed)) setManualExp(true);
        else if (!isActive && prev.active && !hasFailed) setManualExp(false);
    }, [isActive, hasFailed]);

    useEffect(() => {
        if (!isActive || !visibleItems.length) return undefined;
        const tick = () => {
            if (!summaryRef.current) return;
            const { items: ci, turn: ct } = liveDataRef.current;
            const ms = Fmt.computeWorkGroupElapsedMs(ci, ct, Date.now());
            summaryRef.current.textContent = Fmt.summarizeWorkGroup(
                ci,
                true,
                ms !== undefined ? Fmt.formatElapsedDuration(ms, { live: true }) : undefined,
            );
        };
        tick();
        const id = window.setInterval(tick, 1000);
        return () => window.clearInterval(id);
    }, [isActive, visibleItems.length, locale]);

    const segments = useMemo(() => Fmt.groupProcessSegments(visibleItems), [visibleItems, locale]);
    if (!visibleItems.length) return null;

    const expanded = manualExp || forceExpanded;
    const elapsedMs = Fmt.computeWorkGroupElapsedMs(
        visibleItems,
        p.turn,
        isActive ? Date.now() : undefined,
    );
    const headerSummary = Fmt.summarizeWorkGroup(
        visibleItems,
        isActive,
        elapsedMs !== undefined
            ? Fmt.formatElapsedDuration(elapsedMs, { live: isActive })
            : undefined,
    );
    const semanticSummary = Fmt.summarizeWorkGroupSemantic(visibleItems);

    let leadEnd = 0;
    while (leadEnd < segments.length && segments[leadEnd].kind === "thinking") leadEnd += 1;
    const leadThinking = segments.slice(0, leadEnd);
    const timeline = segments.slice(leadEnd);
    const showActivity =
        visibleItems.some((e) => e.kind !== "thinking") && Boolean(semanticSummary);
    const lastToolIdx = timeline.reduce((acc, s, i) => (s.kind === "tool_group" ? i : acc), -1);

    const renderReasoning = (item: C.ThinkingStepItem) => (
        <ReasoningRowView
            key={item.id}
            item={item}
            highlighted={p.highlightedItemId === item.id}
            timestampFormat={timestampFormat}
            onOpenFile={p.onOpenFile}
            onRunCommand={p.onRunCommand}
        />
    );

    return (
        <div
            className={`work-group turn-process-group${isActive ? " turn-process-group--live" : ""}`}
            data-testid="turn-work-group"
            data-group-id={p.groupId}
        >
            <button
                type="button"
                className={`work-group-toggle turn-process-toggle${isActive ? " work-group-toggle--live" : ""}`}
                aria-expanded={expanded}
                title={semanticSummary || headerSummary}
                onClick={() => setManualExp((x) => !x)}
            >
                <span className="work-group-primary">
                    {isActive && <span className="status-dot status-dot--running" />}
                    <span ref={summaryRef} className="work-group-summary">
                        {headerSummary}
                    </span>
                    <Ic.ChevronRightIcon
                        size={13}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>
            <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                <div className="accordion-panel-inner">
                    {expanded && (
                        <div className="work-group-body turn-process-body">
                            {(leadThinking.length > 0 ||
                                (p.planSteps?.length ?? 0) > 0 ||
                                showActivity) && (
                                <div className="process-summary-stack">
                                    {leadThinking.map((s) =>
                                        s.kind === "thinking" ? renderReasoning(s.item) : null,
                                    )}
                                    {p.planSteps && p.planSteps.length > 0 && (
                                        <TasksSummaryRow planSteps={p.planSteps} />
                                    )}
                                    {showActivity && (
                                        <div
                                            className="process-activity-summary"
                                            data-testid="process-activity-summary"
                                        >
                                            <Ic.WrenchIcon
                                                size={13}
                                                className="process-summary-icon"
                                            />
                                            <span>{semanticSummary}</span>
                                        </div>
                                    )}
                                </div>
                            )}
                            {timeline.length > 0 && (
                                <div className="process-timeline">
                                    {timeline.map((s, idx) =>
                                        s.kind === "thinking" ? (
                                            renderReasoning(s.item)
                                        ) : s.kind === "commentary" ? (
                                            <div
                                                key={s.item.id}
                                                className={`process-commentary${p.highlightedItemId === s.item.id ? " step-item--highlighted" : ""}`}
                                                data-item-id={s.item.id}
                                                data-testid="process-commentary"
                                            >
                                                <MarkdownView
                                                    text={s.item.text}
                                                    streaming={s.item.streaming === true}
                                                    compact
                                                    onOpenFile={p.onOpenFile}
                                                    onRunCommand={p.onRunCommand}
                                                />
                                                {s.item.streaming && (
                                                    <span
                                                        className="streaming-cursor"
                                                        aria-label="Streaming commentary"
                                                    />
                                                )}
                                            </div>
                                        ) : s.kind === "tool_group" ? (
                                            <ToolSubGroupView
                                                key={s.id}
                                                groupId={s.id}
                                                category={s.category}
                                                label={s.label}
                                                items={s.items}
                                                isLatestActive={isActive && idx === lastToolIdx}
                                                highlightedItemId={p.highlightedItemId}
                                                onOpenFile={p.onOpenFile}
                                                onLoadFullItem={p.onLoadFullItem}
                                            />
                                        ) : (
                                            <StepItemView
                                                key={s.item.id}
                                                item={s.item}
                                                highlighted={p.highlightedItemId === s.item.id}
                                                timestampFormat={timestampFormat}
                                                onJumpToPath={p.onJumpToPath}
                                                onOpenDiffTab={p.onOpenDiffTab}
                                                onOpenFile={p.onOpenFile}
                                                onRunCommand={p.onRunCommand}
                                                onLoadFullItem={p.onLoadFullItem}
                                            />
                                        ),
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
});

export const TurnWorkGroup = TurnProcessGroup;
export const TurnFold = TurnProcessGroup;
