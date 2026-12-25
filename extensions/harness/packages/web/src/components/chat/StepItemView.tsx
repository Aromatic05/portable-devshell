import type { StepItem, TurnRecord } from "@portable-devshell/harness-contracts";
import { useState } from "react";
import {
    extractToolArgPreview,
    formatDurationMs,
    formatJsonPayload,
    formatTimeShort,
    getToolCategory,
    summarizeWorkGroup,
} from "../../lib/format.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpRightIcon,
    ChevronRightIcon,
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
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onRollbackTurn?: (turnId: string) => void;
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
    onJumpToPath,
    onOpenDiffTab,
    onRollbackTurn,
}: StepItemViewProps) {
    const [expanded, setExpanded] = useState(
        item.kind === "tool_call" ? item.status === "failed" : false,
    );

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
                        {formatTimeShort(item.createdAt)}
                    </div>
                </div>
            );

        case "assistant_message":
            return (
                <div className={`step-assistant${highlightClass}`} data-item-id={item.id}>
                    <MarkdownView text={item.text} />
                    {item.streaming === true ? (
                        <span className="streaming-cursor" aria-label="Streaming" />
                    ) : null}
                    {showTurnFooter &&
                    turn !== undefined &&
                    turn.checkpointRef !== undefined &&
                    onRollbackTurn !== undefined ? (
                        <div className="turn-footer">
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
                        </div>
                    ) : null}
                </div>
            );

        case "thinking":
            return (
                <div className={`step-work-row${highlightClass}`} data-item-id={item.id}>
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
                            <span>{item.streaming === true ? "Thinking..." : "Reasoning"}</span>
                        </span>
                        <span className="step-work-row-right mono tabular-nums">
                            {item.text.length} chars
                        </span>
                    </button>
                    <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                        <div className="accordion-panel-inner">
                            {expanded ? (
                                <div className="step-work-row-body">
                                    <pre className="step-thinking-text" dir="auto">
                                        {item.text}
                                    </pre>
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
            return (
                <div className={`step-work-row${highlightClass}`} data-item-id={item.id}>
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
    forceExpanded?: boolean;
    highlightedItemId?: string;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
}

export function TurnWorkGroup({
    groupId,
    items,
    isLive,
    forceExpanded = false,
    highlightedItemId,
    onJumpToPath,
    onOpenDiffTab,
}: TurnWorkGroupProps) {
    const [manualExpanded, setManualExpanded] = useState(false);
    const expanded = manualExpanded || forceExpanded;
    const summary = summarizeWorkGroup(items, isLive);

    return (
        <div className="work-group" data-testid="turn-work-group" data-group-id={groupId}>
            <button
                type="button"
                className="work-group-toggle"
                aria-expanded={expanded}
                onClick={() => setManualExpanded((prev) => !prev)}
            >
                {isLive ? <span className="status-dot status-dot--running" /> : null}
                <span>{summary}</span>
                <ChevronRightIcon
                    size={13}
                    className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                />
            </button>

            <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                <div className="accordion-panel-inner">
                    {expanded ? (
                        <div className="work-group-body">
                            {items.map((item) => (
                                <StepItemView
                                    key={item.id}
                                    item={item}
                                    highlighted={highlightedItemId === item.id}
                                    onJumpToPath={onJumpToPath}
                                    onOpenDiffTab={onOpenDiffTab}
                                />
                            ))}
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
