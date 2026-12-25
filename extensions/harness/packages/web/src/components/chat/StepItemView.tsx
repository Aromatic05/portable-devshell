import type { StepItem } from "@portable-devshell/harness-contracts";
import { useState } from "react";
import { formatDurationMs, formatJsonPayload, formatTimeShort } from "../../lib/format.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpRightIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    FileDiffIcon,
    ShieldAlertIcon,
    SparklesIcon,
    TerminalIcon,
    UsersIcon,
} from "../ui/Icons.js";
import { MarkdownView } from "./MarkdownView.js";

export interface StepItemViewProps {
    item: StepItem;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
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

function getToolSourceVariant(source: string): BadgeVariant {
    switch (source) {
        case "bridge":
            return "violet";
        case "mcp":
            return "amber";
        default:
            return "neutral";
    }
}

export function StepItemView({ item, onJumpToPath, onOpenDiffTab }: StepItemViewProps) {
    const [expanded, setExpanded] = useState(
        item.kind === "tool_call" ? item.status === "failed" : false,
    );

    switch (item.kind) {
        case "user_message":
            return (
                <div className="step-user" dir="auto">
                    <div>{item.text}</div>
                    {item.attachments !== undefined && item.attachments.length > 0 ? (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
                            {item.attachments.map((att, idx) => (
                                <Badge key={`${att.name}-${idx}`} variant="neutral" size="xs" mono>
                                    {att.name}
                                </Badge>
                            ))}
                        </div>
                    ) : null}
                    <div className="step-user-meta">
                        <span>You</span>
                        <span>{formatTimeShort(item.createdAt)}</span>
                    </div>
                </div>
            );

        case "assistant_message":
            return (
                <div className="step-assistant">
                    <MarkdownView text={item.text} />
                    {item.streaming === true ? (
                        <span className="streaming-cursor" aria-label="Streaming" />
                    ) : null}
                </div>
            );

        case "thinking":
            return (
                <div className="step-card">
                    <button
                        type="button"
                        className="step-card-header"
                        onClick={() => setExpanded((prev) => !prev)}
                        aria-expanded={expanded}
                    >
                        <span className="step-card-header-left">
                            {expanded ? (
                                <ChevronDownIcon size={13} />
                            ) : (
                                <ChevronRightIcon size={13} />
                            )}
                            <SparklesIcon size={13} style={{ color: "var(--accent-violet)" }} />
                            <span style={{ fontWeight: 500 }}>
                                {item.streaming === true ? "Thinking..." : "Reasoning"}
                            </span>
                        </span>
                        <span className="step-card-header-right">
                            <span className="mono" style={{ fontSize: 10.5 }}>
                                {item.text.length} chars
                            </span>
                        </span>
                    </button>
                    {expanded ? (
                        <div className="step-card-body">
                            <pre className="step-thinking-text" dir="auto">
                                {item.text}
                            </pre>
                        </div>
                    ) : null}
                </div>
            );

        case "tool_call": {
            const inputText = formatJsonPayload(item.input);
            const durationText = formatDurationMs(item.durationMs);
            return (
                <div className="step-card">
                    <button
                        type="button"
                        className="step-card-header"
                        onClick={() => setExpanded((prev) => !prev)}
                        aria-expanded={expanded}
                    >
                        <span className="step-card-header-left">
                            {expanded ? (
                                <ChevronDownIcon size={13} />
                            ) : (
                                <ChevronRightIcon size={13} />
                            )}
                            <TerminalIcon size={13} />
                            <span
                                className="mono"
                                style={{ fontWeight: 600, color: "var(--text-primary)" }}
                            >
                                {item.toolName}
                            </span>
                            <Badge variant={getToolSourceVariant(item.source)} size="xs" mono>
                                {item.source}
                            </Badge>
                        </span>
                        <span className="step-card-header-right">
                            {durationText.length > 0 ? (
                                <span className="mono" style={{ fontSize: 10.5 }}>
                                    {durationText}
                                </span>
                            ) : null}
                            <Badge variant={getToolStatusVariant(item.status)} size="xs">
                                {item.status}
                            </Badge>
                        </span>
                    </button>
                    {expanded ? (
                        <div className="step-card-body">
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
            );
        }

        case "agent_event":
            return (
                <div className="step-agent-event">
                    <div className="step-agent-event-main">
                        <UsersIcon size={14} style={{ color: "var(--accent-violet-text)" }} />
                        <Badge variant="violet" size="xs" mono>
                            {item.eventKind}
                        </Badge>
                        <span style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                            {item.summary}
                        </span>
                    </div>
                    <Button
                        variant="secondary"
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
                <div className="step-diff-card">
                    <div className="panel-card-header">
                        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                            <FileDiffIcon size={14} style={{ color: "var(--accent-blue-text)" }} />
                            <strong style={{ fontSize: 12.5 }}>
                                Workspace Diff ({item.files.length} files)
                            </strong>
                            <span className="diff-stats">
                                <span className="diff-add-stat">+{totalAdd}</span>
                                <span className="diff-del-stat">-{totalDel}</span>
                            </span>
                            {item.checkpointRef !== undefined ? (
                                <Badge variant="neutral" size="xs" mono dir="ltr">
                                    {item.checkpointRef}
                                </Badge>
                            ) : null}
                        </div>
                        <Button variant="secondary" size="xs" onClick={onOpenDiffTab}>
                            <span>Inspect Diff</span>
                            <ArrowUpRightIcon size={12} />
                        </Button>
                    </div>
                    {item.files.slice(0, 5).map((file) => (
                        <div key={file.path} className="step-diff-file-row" dir="ltr">
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                                {file.path}
                            </span>
                            <span className="diff-stats">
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
                <div className="step-card">
                    <div className="step-card-header" style={{ cursor: "default" }}>
                        <span className="step-card-header-left">
                            <ShieldAlertIcon size={13} style={{ color: "var(--accent-amber)" }} />
                            <span className="mono" style={{ fontWeight: 600 }}>
                                {item.toolName}
                            </span>
                            <Badge
                                variant={item.source === "bridge" ? "violet" : "amber"}
                                size="xs"
                                mono
                            >
                                {item.source}
                            </Badge>
                            <span style={{ color: "var(--text-secondary)" }}>{item.summary}</span>
                        </span>
                        <span className="step-card-header-right">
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
                <div className={`step-notice${levelClass}`}>
                    <Badge
                        variant={
                            item.level === "error"
                                ? "rose"
                                : item.level === "warning"
                                  ? "amber"
                                  : "blue"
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
