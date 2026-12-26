import type {
    StepItem,
    TimestampFormatMode,
    ToolCallStatus,
    ToolCallVisibility,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState } from "react";
import {
    computeCacheHitPct,
    computeWorkGroupElapsedMs,
    extractToolArgPreview,
    formatCompactNumber,
    formatDurationMs,
    formatElapsedDuration,
    formatJsonPayload,
    formatTimestamp,
    getToolCategory,
    isTurnActivelyRunning,
    summarizeWorkGroup,
    summarizeWorkGroupSemantic,
} from "../../lib/format.js";
import "../../styles/transcript.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpRightIcon,
    CheckIcon,
    ChevronRightIcon,
    CopyIcon,
    FileDiffIcon,
    FileIcon,
    RotateCcwIcon,
    SearchIcon,
    ShieldAlertIcon,
    SparklesIcon,
    TerminalIcon,
    UsersIcon,
} from "../ui/Icons.js";
import { MarkdownView } from "./MarkdownView.js";

export interface StepItemViewProps {
    item: StepItem;
    turn?: TurnRecord;
    showTurnFooter?: boolean;
    canRollback?: boolean;
    highlighted?: boolean;
    timestampFormat?: TimestampFormatMode;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onRollbackTurn?: (turnId: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

function getToolStatusVariant(status: string): BadgeVariant {
    switch (status) {
        case "completed":
            return "emerald";
        case "failed":
            return "rose";
        case "running":
            return "blue";
        default:
            return "neutral";
    }
}

function ToolCategoryIcon({ toolName }: { toolName: string }) {
    const category = getToolCategory(toolName);
    if (category === "file") {
        return <FileIcon size={12} />;
    }
    if (category === "search") {
        return <SearchIcon size={12} />;
    }
    return <TerminalIcon size={12} />;
}

export function StepItemView({
    item,
    turn,
    showTurnFooter = false,
    canRollback = false,
    highlighted = false,
    timestampFormat = "locale",
    onJumpToPath,
    onOpenDiffTab,
    onRollbackTurn,
    onOpenFile,
    onRunCommand,
}: StepItemViewProps) {
    const isThinkingStreaming = item.kind === "thinking" && item.streaming === true;
    const toolStatus: ToolCallStatus | undefined =
        item.kind === "tool_call" ? item.status : undefined;

    const [expanded, setExpanded] = useState(
        item.kind === "tool_call"
            ? item.status === "failed"
            : item.kind === "thinking"
              ? item.streaming === true
              : false,
    );
    const [copiedMarkdown, setCopiedMarkdown] = useState(false);

    const prevToolStatusRef = useRef<ToolCallStatus | undefined>(toolStatus);
    const prevThinkingStreamingRef = useRef<boolean>(isThinkingStreaming);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        if (toolStatus === undefined) {
            return;
        }
        const prev = prevToolStatusRef.current;
        prevToolStatusRef.current = toolStatus;
        if (toolStatus === "failed" && prev !== "failed") {
            setExpanded(true);
        }
    }, [toolStatus]);

    useEffect(() => {
        if (item.kind !== "thinking") {
            return;
        }
        const prev = prevThinkingStreamingRef.current;
        prevThinkingStreamingRef.current = isThinkingStreaming;
        if (isThinkingStreaming && !prev) {
            setExpanded(true);
        } else if (!isThinkingStreaming && prev) {
            setExpanded(false);
        }
    }, [item.kind, isThinkingStreaming]);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    const highlightClass = highlighted ? " step-item--highlighted" : "";

    switch (item.kind) {
        case "user_message":
            return (
                <div className={`step-user${highlightClass}`} data-item-id={item.id} dir="auto">
                    <div className="step-user-text">{item.text}</div>
                    {item.attachments !== undefined && item.attachments.length > 0 ? (
                        <div className="step-user-attachments">
                            {item.attachments.map((att, idx) => (
                                <Badge key={`${att.name}-${idx}`} variant="neutral" size="xs" mono>
                                    {att.name}
                                </Badge>
                            ))}
                        </div>
                    ) : null}
                    <div className="step-user-meta tabular-nums">
                        {formatTimestamp(item.createdAt, timestampFormat)}
                    </div>
                </div>
            );

        case "assistant_message": {
            const isStreaming = item.streaming === true;
            const timeLabel = formatTimestamp(item.createdAt, timestampFormat);
            const showRestoreButton =
                showTurnFooter &&
                turn !== undefined &&
                turn.checkpointRef !== undefined &&
                onRollbackTurn !== undefined;

            const turnUsage =
                !isStreaming && showTurnFooter && turn !== undefined ? turn.tokenUsage : undefined;
            const turnDurationMs = (() => {
                if (turn === undefined || turn.finishedAt === undefined) {
                    return undefined;
                }
                const startMs = Date.parse(turn.startedAt);
                const endMs = Date.parse(turn.finishedAt);
                if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
                    return undefined;
                }
                return endMs - startMs;
            })();
            const cacheHitPct =
                turnUsage !== undefined
                    ? computeCacheHitPct(turnUsage.inputTokens, turnUsage.cachedTokens)
                    : undefined;
            const tokensPerSec =
                turnUsage !== undefined &&
                turnUsage.outputTokens > 0 &&
                turnDurationMs !== undefined &&
                turnDurationMs > 200
                    ? Math.round(turnUsage.outputTokens / (turnDurationMs / 1000))
                    : undefined;
            const showTurnTelemetry =
                turnUsage !== undefined &&
                (cacheHitPct !== undefined ||
                    (tokensPerSec !== undefined && tokensPerSec > 0) ||
                    (turnDurationMs !== undefined && turnDurationMs > 0));

            const handleCopyMarkdown = (): void => {
                if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
                    void navigator.clipboard.writeText(item.text).then(
                        () => {
                            setCopiedMarkdown(true);
                            if (copyTimerRef.current !== null) {
                                window.clearTimeout(copyTimerRef.current);
                            }
                            copyTimerRef.current = window.setTimeout(() => {
                                setCopiedMarkdown(false);
                                copyTimerRef.current = null;
                            }, 1600);
                        },
                        () => undefined,
                    );
                }
            };

            return (
                <div className={`step-assistant${highlightClass}`} data-item-id={item.id}>
                    <MarkdownView
                        text={item.text}
                        streaming={isStreaming}
                        onOpenFile={onOpenFile}
                        onRunCommand={onRunCommand}
                    />
                    {isStreaming ? (
                        <span className="streaming-cursor" aria-label="Streaming" />
                    ) : null}
                    {!isStreaming || showRestoreButton ? (
                        <div className="step-assistant-footer">
                            <div
                                className={`step-assistant-actions${copiedMarkdown || showRestoreButton ? " step-assistant-actions--visible" : ""}`}
                            >
                                {!isStreaming && item.text.length > 0 ? (
                                    <button
                                        type="button"
                                        className={`step-assistant-action-btn${copiedMarkdown ? " step-assistant-action-btn--copied" : ""}`}
                                        aria-label={
                                            copiedMarkdown ? "Copied markdown" : "Copy markdown"
                                        }
                                        title={copiedMarkdown ? "Copied markdown" : "Copy markdown"}
                                        onClick={handleCopyMarkdown}
                                    >
                                        {copiedMarkdown ? (
                                            <CheckIcon size={12} />
                                        ) : (
                                            <CopyIcon size={12} />
                                        )}
                                        <span>{copiedMarkdown ? "Copied" : "Copy"}</span>
                                    </button>
                                ) : null}
                                {showRestoreButton ? (
                                    <button
                                        type="button"
                                        className="turn-restore-btn"
                                        disabled={!canRollback}
                                        title={
                                            canRollback
                                                ? `Restore checkpoint ${turn.checkpointRef}`
                                                : "Current driver does not support conversation rollback"
                                        }
                                        onClick={() => onRollbackTurn(turn.id)}
                                    >
                                        <RotateCcwIcon size={12} />
                                        <span>Restore checkpoint</span>
                                    </button>
                                ) : null}
                            </div>
                            <div className="step-assistant-meta">
                                {showTurnTelemetry && turnUsage !== undefined ? (
                                    <div
                                        className="step-turn-telemetry"
                                        data-testid="turn-telemetry"
                                    >
                                        {cacheHitPct !== undefined ? (
                                            <span
                                                className="turn-telemetry-pill turn-telemetry-pill--cache tabular-nums"
                                                title={`Prompt cache hit rate: ${cacheHitPct}% (${formatCompactNumber(turnUsage.cachedTokens ?? 0)} cached)`}
                                            >
                                                Cache {cacheHitPct}%
                                            </span>
                                        ) : null}
                                        {tokensPerSec !== undefined && tokensPerSec > 0 ? (
                                            <span
                                                className="turn-telemetry-pill tabular-nums"
                                                title={`${turnUsage.outputTokens.toLocaleString()} output tokens`}
                                            >
                                                {tokensPerSec} tok/s
                                            </span>
                                        ) : null}
                                        {turnDurationMs !== undefined && turnDurationMs > 0 ? (
                                            <span className="turn-telemetry-pill tabular-nums">
                                                {formatDurationMs(turnDurationMs)}
                                            </span>
                                        ) : null}
                                    </div>
                                ) : null}
                                {!isStreaming && timeLabel.length > 0 ? (
                                    <span className="step-assistant-time tabular-nums">
                                        {timeLabel}
                                    </span>
                                ) : null}
                            </div>
                        </div>
                    ) : null}
                </div>
            );
        }

        case "thinking":
            return (
                <div
                    className={`step-work-row${isThinkingStreaming ? " step-thinking--streaming" : ""}${highlightClass}`}
                    data-item-id={item.id}
                >
                    <button
                        type="button"
                        className="step-work-row-header"
                        onClick={() => setExpanded((prev) => !prev)}
                        aria-expanded={expanded}
                    >
                        <span className="step-work-row-left">
                            <ChevronRightIcon
                                size={12}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
                            <SparklesIcon size={12} />
                            {isThinkingStreaming ? (
                                <span className="thinking-pulse-dot" aria-hidden="true" />
                            ) : null}
                            <span>{isThinkingStreaming ? "Thinking..." : "Reasoning"}</span>
                        </span>
                        <span className="step-work-row-right mono tabular-nums">
                            {item.text.length} chars
                        </span>
                    </button>
                    <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                        <div className="accordion-panel-inner">
                            {expanded ? (
                                <div
                                    className={
                                        isThinkingStreaming
                                            ? "step-thinking-live-preview"
                                            : "step-work-row-body"
                                    }
                                >
                                    <div className="step-thinking-md">
                                        <MarkdownView
                                            text={item.text}
                                            streaming={isThinkingStreaming}
                                            compact
                                            onOpenFile={onOpenFile}
                                            onRunCommand={onRunCommand}
                                        />
                                        {isThinkingStreaming ? (
                                            <span
                                                className="streaming-cursor"
                                                aria-label="Streaming reasoning"
                                            />
                                        ) : null}
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            );

        case "tool_call": {
            const inputText = formatJsonPayload(item.input);
            const argPreview = extractToolArgPreview(item.toolName, item.input);
            const durationText = formatDurationMs(item.durationMs);
            const failedClass = item.status === "failed" ? " step-work-row--failed" : "";
            return (
                <div
                    className={`step-work-row${failedClass}${highlightClass}`}
                    data-item-id={item.id}
                >
                    <button
                        type="button"
                        className="step-work-row-header"
                        onClick={() => setExpanded((prev) => !prev)}
                        aria-expanded={expanded}
                    >
                        <span className="step-work-row-left">
                            <ChevronRightIcon
                                size={12}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
                            <ToolCategoryIcon toolName={item.toolName} />
                            <span className="mono step-tool-name">{item.toolName}</span>
                            {!expanded && argPreview.length > 0 ? (
                                <span
                                    className="step-tool-preview mono"
                                    dir="ltr"
                                    title={argPreview}
                                >
                                    {argPreview}
                                </span>
                            ) : (
                                <span className="step-source-tag mono">{item.source}</span>
                            )}
                        </span>
                        <span className="step-work-row-right">
                            {durationText.length > 0 ? (
                                <span className="mono tabular-nums">{durationText}</span>
                            ) : null}
                            <Badge variant={getToolStatusVariant(item.status)} size="xs">
                                {item.status}
                            </Badge>
                        </span>
                    </button>
                    <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                        <div className="accordion-panel-inner">
                            {expanded ? (
                                <div className="step-work-row-body">
                                    <div>
                                        <div className="code-block-label">Input</div>
                                        <pre className="payload-pre" dir="ltr">
                                            {inputText.length > 0 ? inputText : "{}"}
                                        </pre>
                                    </div>
                                    {item.output !== undefined && item.output.length > 0 ? (
                                        <div>
                                            <div className="code-block-label">Output</div>
                                            <pre className="payload-pre" dir="ltr">
                                                {item.output}
                                            </pre>
                                        </div>
                                    ) : null}
                                    {item.error !== undefined && item.error.length > 0 ? (
                                        <div>
                                            <div
                                                className="code-block-label"
                                                style={{ color: "var(--accent-rose-text)" }}
                                            >
                                                Error
                                            </div>
                                            <pre
                                                className="payload-pre"
                                                dir="ltr"
                                                style={{ borderColor: "var(--accent-rose-border)" }}
                                            >
                                                {item.error}
                                            </pre>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            );
        }

        case "agent_event":
            return (
                <div className={`step-agent-event${highlightClass}`} data-item-id={item.id}>
                    <div className="step-agent-event-main">
                        <UsersIcon size={13} style={{ color: "var(--text-muted)" }} />
                        <span className="step-source-tag mono">{item.eventKind}</span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </div>
                    <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => onJumpToPath(item.targetPath)}
                        dir="ltr"
                    >
                        <span className="mono">{item.targetPath}</span>
                        <ArrowUpRightIcon size={12} />
                    </Button>
                </div>
            );

        case "diff_summary": {
            const totalAdd = item.files.reduce((sum, file) => sum + file.additions, 0);
            const totalDel = item.files.reduce((sum, file) => sum + file.deletions, 0);
            return (
                <div className={`step-diff-card${highlightClass}`} data-item-id={item.id}>
                    <div className="step-diff-header">
                        <div className="step-diff-title">
                            <FileDiffIcon size={13} />
                            <span>
                                {item.files.length} {item.files.length === 1 ? "file" : "files"}{" "}
                                changed
                            </span>
                            <span className="diff-stats tabular-nums">
                                <span className="diff-add-stat">+{totalAdd}</span>
                                <span className="diff-del-stat">-{totalDel}</span>
                            </span>
                        </div>
                        <Button variant="secondary" size="xs" onClick={onOpenDiffTab}>
                            <span>Inspect Diff</span>
                            <ArrowUpRightIcon size={12} />
                        </Button>
                    </div>
                    {item.files.slice(0, 6).map((file) => (
                        <div key={file.path} className="step-diff-file-row" dir="ltr">
                            <span className="step-diff-file-name">{file.path}</span>
                            <span className="diff-stats tabular-nums">
                                <span className="diff-add-stat">+{file.additions}</span>
                                <span className="diff-del-stat">-{file.deletions}</span>
                            </span>
                        </div>
                    ))}
                </div>
            );
        }

        case "approval": {
            const statusVariant: BadgeVariant =
                item.status === "approved"
                    ? "emerald"
                    : item.status === "denied"
                      ? "rose"
                      : "amber";
            return (
                <div className={`step-work-row${highlightClass}`} data-item-id={item.id}>
                    <div className="step-work-row-header" style={{ cursor: "default" }}>
                        <span className="step-work-row-left">
                            <ShieldAlertIcon size={12} style={{ color: "var(--accent-amber)" }} />
                            <span className="mono step-tool-name">{item.toolName}</span>
                            <span className="step-agent-summary">{item.summary}</span>
                        </span>
                        <span className="step-work-row-right">
                            <Badge variant={statusVariant} size="xs">
                                {item.decision ?? item.status}
                            </Badge>
                        </span>
                    </div>
                </div>
            );
        }

        case "system_notice": {
            const levelClass =
                item.level === "error"
                    ? " step-notice--error"
                    : item.level === "warning"
                      ? " step-notice--warning"
                      : "";
            return (
                <div className={`step-notice${levelClass}${highlightClass}`} data-item-id={item.id}>
                    <Badge
                        variant={
                            item.level === "error"
                                ? "rose"
                                : item.level === "warning"
                                  ? "amber"
                                  : "neutral"
                        }
                        size="xs"
                    >
                        {item.level}
                    </Badge>
                    <span>{item.text}</span>
                </div>
            );
        }
    }
}

export interface TurnWorkGroupProps {
    groupId: string;
    items: readonly StepItem[];
    isLive: boolean;
    turn?: TurnRecord;
    toolCallVisibility?: ToolCallVisibility;
    timestampFormat?: TimestampFormatMode;
    forceExpanded?: boolean;
    highlightedItemId?: string;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

export type TurnFoldProps = TurnWorkGroupProps;

export function TurnWorkGroup({
    groupId,
    items,
    isLive,
    turn,
    toolCallVisibility = "showAll",
    timestampFormat = "locale",
    forceExpanded = false,
    highlightedItemId,
    onJumpToPath,
    onOpenDiffTab,
    onOpenFile,
    onRunCommand,
}: TurnWorkGroupProps) {
    const visibleGroupItems =
        toolCallVisibility === "showAll"
            ? items
            : items.filter((entry) => {
                  if (toolCallVisibility === "hideSuccessful") {
                      return !(entry.kind === "tool_call" && entry.status === "completed");
                  }
                  if (toolCallVisibility === "hideAll") {
                      return entry.kind !== "tool_call";
                  }
                  return false;
              });

    const hasFailedTool = visibleGroupItems.some(
        (i) => i.kind === "tool_call" && i.status === "failed",
    );
    const [manualExpanded, setManualExpanded] = useState(hasFailedTool);
    const prevHasFailedToolRef = useRef<boolean>(hasFailedTool);
    const isActive = isLive || isTurnActivelyRunning(turn);
    const summaryRef = useRef<HTMLSpanElement | null>(null);
    const itemsRef = useRef(visibleGroupItems);
    itemsRef.current = visibleGroupItems;
    const turnRef = useRef(turn);
    turnRef.current = turn;

    useEffect(() => {
        const prev = prevHasFailedToolRef.current;
        prevHasFailedToolRef.current = hasFailedTool;
        if (hasFailedTool && !prev) {
            setManualExpanded(true);
        }
    }, [hasFailedTool]);

    // Update live elapsed summary directly via DOM ref so the expanded tool subtree does not re-render every second.
    useEffect(() => {
        if (!isActive || visibleGroupItems.length === 0) {
            return undefined;
        }
        const updateSummaryDom = (): void => {
            const el = summaryRef.current;
            if (el === null) {
                return;
            }
            const liveMs = computeWorkGroupElapsedMs(itemsRef.current, turnRef.current, Date.now());
            const liveElapsedText =
                liveMs !== undefined ? formatElapsedDuration(liveMs, { live: true }) : undefined;
            el.textContent = summarizeWorkGroup(itemsRef.current, true, liveElapsedText);
        };
        updateSummaryDom();
        const intervalId = window.setInterval(updateSummaryDom, 1000);
        return () => {
            window.clearInterval(intervalId);
        };
    }, [isActive, visibleGroupItems.length]);

    if (visibleGroupItems.length === 0) {
        return null;
    }

    const expanded = manualExpanded || forceExpanded;
    const elapsedMs = computeWorkGroupElapsedMs(
        visibleGroupItems,
        turn,
        isActive ? Date.now() : undefined,
    );
    const elapsedText =
        elapsedMs !== undefined ? formatElapsedDuration(elapsedMs, { live: isActive }) : undefined;
    const summary = summarizeWorkGroup(visibleGroupItems, isActive, elapsedText);
    const semanticSummary = summarizeWorkGroupSemantic(visibleGroupItems);

    return (
        <div className="work-group" data-testid="turn-work-group" data-group-id={groupId}>
            <button
                type="button"
                className={`work-group-toggle${isActive ? " work-group-toggle--live" : ""}`}
                aria-expanded={expanded}
                title={semanticSummary.length > 0 ? semanticSummary : summary}
                onClick={() => setManualExpanded((prev) => !prev)}
            >
                <span className="work-group-primary">
                    {isActive ? <span className="status-dot status-dot--running" /> : null}
                    <span ref={summaryRef} className="work-group-summary">
                        {summary}
                    </span>
                    <ChevronRightIcon
                        size={13}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
                {semanticSummary.length > 0 ? (
                    <span className="work-group-semantic">{semanticSummary}</span>
                ) : null}
            </button>

            <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                <div className="accordion-panel-inner">
                    {expanded ? (
                        <div className="work-group-body">
                            {visibleGroupItems.map((item) => (
                                <StepItemView
                                    key={item.id}
                                    item={item}
                                    highlighted={highlightedItemId === item.id}
                                    timestampFormat={timestampFormat}
                                    onJumpToPath={onJumpToPath}
                                    onOpenDiffTab={onOpenDiffTab}
                                    onOpenFile={onOpenFile}
                                    onRunCommand={onRunCommand}
                                />
                            ))}
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}

export const TurnFold = TurnWorkGroup;
