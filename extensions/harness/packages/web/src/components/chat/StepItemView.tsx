import type {
    JsonValue,
    StepItem,
    ThinkingStepItem,
    ThreadPlanStep,
    TimestampFormatMode,
    ToolCallStatus,
    ToolCallStepItem,
    ToolCallVisibility,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    classifySemanticTool,
    computeCacheHitPct,
    computeWorkGroupElapsedMs,
    extractFileEditDiffLines,
    extractReasoningPreview,
    extractShellCommand,
    extractToolArgPreview,
    extractToolFilePath,
    formatCompactNumber,
    formatDurationMs,
    formatElapsedDuration,
    formatJsonPayload,
    formatTimestamp,
    groupProcessSegments,
    isTurnActivelyRunning,
    summarizeWorkGroup,
    summarizeWorkGroupSemantic,
    type SemanticToolKind,
} from "../../lib/format.js";
import { tokenizeLine } from "../../lib/syntax.js";
import "../../styles/transcript.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowDownIcon,
    ArrowUpRightIcon,
    BrainIcon,
    CheckIcon,
    ChevronRightIcon,
    ClockIcon,
    CopyIcon,
    FileDiffIcon,
    FileIcon,
    ListChecksIcon,
    MessageSquareIcon,
    RotateCcwIcon,
    SearchIcon,
    ShieldAlertIcon,
    TerminalIcon,
    UsersIcon,
    WrenchIcon,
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

const SHELL_COMMAND_COLLAPSE_LINES = 4;
const DIFF_PREVIEW_COLLAPSE_LINES = 40;

function isJsonObject(value: JsonValue | undefined): value is Record<string, JsonValue> {
    return (
        value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
    );
}

function SemanticCategoryIcon({
    category,
    size = 13,
}: {
    category: SemanticToolKind;
    size?: number;
}) {
    switch (category) {
        case "command":
            return <TerminalIcon size={size} />;
        case "read":
            return <FileIcon size={size} />;
        case "edit":
            return <FileDiffIcon size={size} />;
        case "search":
            return <SearchIcon size={size} />;
        case "event_wait":
        case "trigger":
            return <ClockIcon size={size} />;
        case "channel":
            return <MessageSquareIcon size={size} />;
        default:
            return <WrenchIcon size={size} />;
    }
}

function HighlightedShellCode({ text }: { text: string }) {
    const lines = text.split("\n");
    return (
        <>
            {lines.map((line, lineIdx) => {
                const tokens = tokenizeLine(line, "bash");
                return (
                    <span key={lineIdx} className="tool-shell-cmd-line">
                        {tokens.length === 0
                            ? " "
                            : tokens.map((tok, tokIdx) =>
                                  tok.kind === "plain" ? (
                                      <span key={tokIdx}>{tok.value}</span>
                                  ) : (
                                      <span key={tokIdx} className={`tok-${tok.kind}`}>
                                          {tok.value}
                                      </span>
                                  ),
                              )}
                        {lineIdx < lines.length - 1 ? "\n" : null}
                    </span>
                );
            })}
        </>
    );
}

interface ScrollableOutputViewportProps {
    output?: string;
    isRunning: boolean;
    error?: string;
    exitCode?: number;
    emptyHint?: string;
}

function ScrollableOutputViewport({
    output,
    isRunning,
    error,
    exitCode,
    emptyHint,
}: ScrollableOutputViewportProps) {
    const scrollRef = useRef<HTMLPreElement | null>(null);
    const atBottomRef = useRef(isRunning);
    const [showScrollPill, setShowScrollPill] = useState(false);

    const handleScroll = (): void => {
        const el = scrollRef.current;
        if (el === null) {
            return;
        }
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nearBottom = distance < 24;
        atBottomRef.current = nearBottom;
        const hasOverflow = el.scrollHeight > el.clientHeight + 8;
        setShowScrollPill(!nearBottom && hasOverflow);
    };

    const scrollToBottom = (): void => {
        const el = scrollRef.current;
        if (el === null) {
            return;
        }
        el.scrollTop = el.scrollHeight;
        atBottomRef.current = true;
        setShowScrollPill(false);
    };

    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (el === null) {
            return;
        }
        const hasOverflow = el.scrollHeight > el.clientHeight + 8;
        if (isRunning && atBottomRef.current) {
            el.scrollTop = el.scrollHeight;
            setShowScrollPill(false);
        } else {
            const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
            setShowScrollPill(hasOverflow && distance >= 24);
        }
    }, [output, isRunning]);

    const hasOutput = output !== undefined && output.length > 0;
    const hasError = error !== undefined && error.length > 0;
    const hasNonZeroExit = exitCode !== undefined && exitCode !== 0;

    return (
        <div className="tool-output-zone">
            {hasOutput ? (
                <div className="tool-output-viewport-wrap">
                    <pre
                        ref={scrollRef}
                        className="tool-output-viewport"
                        dir="ltr"
                        data-testid="tool-output-viewport"
                        onScroll={handleScroll}
                    >
                        {output}
                    </pre>
                    {showScrollPill ? (
                        <button
                            type="button"
                            className="tool-output-scroll-pill"
                            data-testid="tool-output-scroll-pill"
                            onClick={scrollToBottom}
                        >
                            <ArrowDownIcon size={11} />
                            <span>Scroll to bottom</span>
                        </button>
                    ) : null}
                </div>
            ) : isRunning ? (
                <div className="tool-output-running" data-testid="tool-output-running">
                    <span className="thinking-pulse-dot" aria-hidden="true" />
                    <span>Running...</span>
                </div>
            ) : !hasError && !hasNonZeroExit && emptyHint !== undefined ? (
                <div className="tool-output-empty">{emptyHint}</div>
            ) : null}

            {hasNonZeroExit || hasError ? (
                <div className="tool-output-error-box" dir="ltr">
                    {hasNonZeroExit ? (
                        <div className="tool-output-exit-label">Exit code {exitCode}</div>
                    ) : null}
                    {hasError ? <pre className="tool-output-error-pre">{error}</pre> : null}
                </div>
            ) : null}
        </div>
    );
}

function RawParametersToggle({ input }: { input: JsonValue | undefined }) {
    const [open, setOpen] = useState(false);
    const formatted = useMemo(() => formatJsonPayload(input), [input]);
    if (formatted.length === 0 || formatted === "{}") {
        return null;
    }
    return (
        <div className="tool-raw-params">
            <button
                type="button"
                className="tool-raw-params-toggle"
                aria-expanded={open}
                onClick={() => setOpen((prev) => !prev)}
            >
                <ChevronRightIcon
                    size={11}
                    className={`chevron-rot${open ? " chevron-rot--open" : ""}`}
                />
                <span>Raw parameters</span>
            </button>
            {open ? (
                <pre className="payload-pre tool-raw-params-pre" dir="ltr">
                    {formatted}
                </pre>
            ) : null}
        </div>
    );
}

interface SemanticToolViewProps {
    item: ToolCallStepItem;
    defaultExpanded?: boolean;
    highlighted?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
}

function ShellToolView({
    item,
    defaultExpanded = false,
    highlighted = false,
}: SemanticToolViewProps) {
    const isRunning = item.status === "running";
    const isFailed = item.status === "failed";
    const [expanded, setExpanded] = useState(defaultExpanded || isFailed || isRunning);
    const [cmdExpanded, setCmdExpanded] = useState(false);
    const [copiedCmd, setCopiedCmd] = useState(false);
    const prevStatusRef = useRef<ToolCallStatus>(item.status);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        const prev = prevStatusRef.current;
        prevStatusRef.current = item.status;
        if (item.status === "failed" && prev !== "failed") {
            setExpanded(true);
        } else if (item.status === "running" && prev !== "running") {
            setExpanded(true);
        }
    }, [item.status]);

    useEffect(() => {
        if (defaultExpanded) {
            setExpanded(true);
        }
    }, [defaultExpanded]);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    const commandText = extractShellCommand(item.input).trim();
    const singleLinePreview =
        commandText.length > 0
            ? commandText.replace(/\s+/gu, " ").slice(0, 96) +
              (commandText.replace(/\s+/gu, " ").length > 96 ? "…" : "")
            : item.toolName;
    const commandLines = commandText.length > 0 ? commandText.split("\n") : [];
    const isLongCommand = commandLines.length > SHELL_COMMAND_COLLAPSE_LINES;
    const displayedCommand =
        isLongCommand && !cmdExpanded
            ? commandLines.slice(0, SHELL_COMMAND_COLLAPSE_LINES).join("\n")
            : commandText;
    const durationText = formatDurationMs(item.durationMs);
    const highlightClass = highlighted ? " step-item--highlighted" : "";

    const handleCopyCommand = (): void => {
        if (
            commandText.length === 0 ||
            typeof navigator === "undefined" ||
            navigator.clipboard === undefined
        ) {
            return;
        }
        void navigator.clipboard.writeText(commandText).then(
            () => {
                setCopiedCmd(true);
                if (copyTimerRef.current !== null) {
                    window.clearTimeout(copyTimerRef.current);
                }
                copyTimerRef.current = window.setTimeout(() => {
                    setCopiedCmd(false);
                    copyTimerRef.current = null;
                }, 1400);
            },
            () => undefined,
        );
    };

    return (
        <div
            className={`tool-semantic-item tool-semantic-item--shell${isFailed ? " tool-semantic-item--failed" : ""}${highlightClass}`}
            data-item-id={item.id}
            data-tool-name={item.toolName}
            data-testid="shell-tool-item"
        >
            <button
                type="button"
                className="tool-semantic-header"
                aria-expanded={expanded}
                title={item.toolName}
                onClick={() => setExpanded((prev) => !prev)}
            >
                <span className="tool-semantic-header-left">
                    <ChevronRightIcon
                        size={11}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                    <span className="tool-shell-prompt-glyph" aria-hidden="true">
                        &gt;_
                    </span>
                    <span className="tool-semantic-preview mono" dir="ltr">
                        {singleLinePreview}
                    </span>
                </span>
                <span className="tool-semantic-header-right">
                    {isRunning ? (
                        <span className="tool-status-running">
                            <span className="thinking-pulse-dot" aria-hidden="true" />
                            <span>Running</span>
                        </span>
                    ) : null}
                    {durationText.length > 0 ? (
                        <span className="tool-duration mono tabular-nums">{durationText}</span>
                    ) : null}
                    {isFailed ? (
                        <Badge variant="rose" size="xs">
                            {item.exitCode !== undefined ? `exit ${item.exitCode}` : "failed"}
                        </Badge>
                    ) : item.exitCode !== undefined && item.exitCode !== 0 ? (
                        <Badge variant="rose" size="xs">
                            exit {item.exitCode}
                        </Badge>
                    ) : null}
                </span>
            </button>

            {expanded ? (
                <div className="tool-shell-card" data-testid="shell-tool-card">
                    <div className="tool-shell-cmd-box" dir="ltr">
                        <div className="tool-shell-cmd-row">
                            <span className="tool-shell-dollar" aria-hidden="true">
                                $
                            </span>
                            <pre className="tool-shell-cmd-pre">
                                <HighlightedShellCode
                                    text={
                                        displayedCommand.length > 0
                                            ? displayedCommand
                                            : item.toolName
                                    }
                                />
                            </pre>
                            {commandText.length > 0 ? (
                                <button
                                    type="button"
                                    className="tool-shell-copy-btn"
                                    aria-label={copiedCmd ? "Copied command" : "Copy command"}
                                    title={copiedCmd ? "Copied" : "Copy command"}
                                    onClick={handleCopyCommand}
                                >
                                    {copiedCmd ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                                </button>
                            ) : null}
                        </div>
                        {isLongCommand ? (
                            <button
                                type="button"
                                className="tool-shell-show-more-btn"
                                onClick={() => setCmdExpanded((prev) => !prev)}
                            >
                                {cmdExpanded
                                    ? "Show less"
                                    : `Show more (${commandLines.length - SHELL_COMMAND_COLLAPSE_LINES} more lines)`}
                            </button>
                        ) : null}
                    </div>

                    <ScrollableOutputViewport
                        output={item.output}
                        isRunning={isRunning}
                        error={item.error}
                        exitCode={item.exitCode}
                        emptyHint={item.status === "completed" ? "(no output)" : undefined}
                    />
                </div>
            ) : null}
        </div>
    );
}

function FileEditToolView({
    item,
    defaultExpanded = false,
    highlighted = false,
    onOpenFile,
}: SemanticToolViewProps) {
    const isRunning = item.status === "running";
    const isFailed = item.status === "failed";
    const [expanded, setExpanded] = useState(defaultExpanded || isFailed);
    const [showAllDiff, setShowAllDiff] = useState(false);

    useEffect(() => {
        if (defaultExpanded || isFailed) {
            setExpanded(true);
        }
    }, [defaultExpanded, isFailed]);

    const diff = useMemo(() => extractFileEditDiffLines(item.input), [item.input]);
    const filePath = diff.path ?? extractToolArgPreview(item.toolName, item.input) ?? item.toolName;
    const durationText = formatDurationMs(item.durationMs);
    const highlightClass = highlighted ? " step-item--highlighted" : "";
    const isLongDiff = diff.lines.length > DIFF_PREVIEW_COLLAPSE_LINES;
    const visibleLines =
        isLongDiff && !showAllDiff ? diff.lines.slice(0, DIFF_PREVIEW_COLLAPSE_LINES) : diff.lines;

    return (
        <div
            className={`tool-semantic-item${isFailed ? " tool-semantic-item--failed" : ""}${highlightClass}`}
            data-item-id={item.id}
            data-tool-name={item.toolName}
            data-testid="file-edit-tool-item"
        >
            <div className="tool-semantic-header-row">
                <button
                    type="button"
                    className="tool-semantic-header"
                    aria-expanded={expanded}
                    title={item.toolName}
                    onClick={() => setExpanded((prev) => !prev)}
                >
                    <span className="tool-semantic-header-left">
                        <ChevronRightIcon
                            size={11}
                            className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                        />
                        <FileDiffIcon size={12} />
                        <span className="tool-semantic-path mono" dir="ltr">
                            {filePath}
                        </span>
                        {diff.additions > 0 || diff.deletions > 0 ? (
                            <span className="diff-stats tabular-nums">
                                {diff.additions > 0 ? (
                                    <span className="diff-add-stat">+{diff.additions}</span>
                                ) : null}
                                {diff.deletions > 0 ? (
                                    <span className="diff-del-stat">-{diff.deletions}</span>
                                ) : null}
                            </span>
                        ) : null}
                    </span>
                    <span className="tool-semantic-header-right">
                        {isRunning ? (
                            <span className="tool-status-running">
                                <span className="thinking-pulse-dot" aria-hidden="true" />
                                <span>Editing</span>
                            </span>
                        ) : null}
                        {durationText.length > 0 ? (
                            <span className="tool-duration mono tabular-nums">{durationText}</span>
                        ) : null}
                        {isFailed ? (
                            <Badge variant="rose" size="xs">
                                failed
                            </Badge>
                        ) : null}
                    </span>
                </button>
                {onOpenFile !== undefined && diff.path !== undefined ? (
                    <button
                        type="button"
                        className="tool-open-file-btn"
                        title={`Open ${diff.path}`}
                        aria-label={`Open ${diff.path}`}
                        onClick={() => onOpenFile(diff.path!)}
                    >
                        <ArrowUpRightIcon size={12} />
                    </button>
                ) : null}
            </div>

            {expanded ? (
                <div className="tool-semantic-body">
                    {visibleLines.length > 0 ? (
                        <div className="tool-diff-preview" dir="ltr" data-testid="file-edit-diff">
                            {visibleLines.map((line, idx) => (
                                <div
                                    key={idx}
                                    className={`tool-diff-line tool-diff-line--${line.kind}`}
                                >
                                    <span className="tool-diff-sign" aria-hidden="true">
                                        {line.kind === "add"
                                            ? "+"
                                            : line.kind === "del"
                                              ? "-"
                                              : line.kind === "hunk"
                                                ? ""
                                                : " "}
                                    </span>
                                    <span className="tool-diff-text">{line.content || " "}</span>
                                </div>
                            ))}
                            {isLongDiff ? (
                                <button
                                    type="button"
                                    className="tool-shell-show-more-btn"
                                    onClick={() => setShowAllDiff((prev) => !prev)}
                                >
                                    {showAllDiff
                                        ? "Show less"
                                        : `Show more (${diff.lines.length - DIFF_PREVIEW_COLLAPSE_LINES} more lines)`}
                                </button>
                            ) : null}
                        </div>
                    ) : null}

                    {(item.output !== undefined && item.output.length > 0) ||
                    (item.error !== undefined && item.error.length > 0) ||
                    isRunning ? (
                        <ScrollableOutputViewport
                            output={item.output}
                            isRunning={isRunning}
                            error={item.error}
                            exitCode={item.exitCode}
                        />
                    ) : null}

                    <RawParametersToggle input={item.input} />
                </div>
            ) : null}
        </div>
    );
}

function summarizeSpecialToolChips(
    category: SemanticToolKind,
    input: JsonValue | undefined,
): Array<{ label: string; value: string }> {
    const chips: Array<{ label: string; value: string }> = [];
    if (!isJsonObject(input)) {
        return chips;
    }

    if (category === "read") {
        const path = extractToolFilePath(input);
        if (path !== undefined) {
            chips.push({ label: "File", value: path });
        }
        const start =
            typeof input.StartLine === "number"
                ? input.StartLine
                : typeof input.start_line === "number"
                  ? input.start_line
                  : typeof input.offset === "number"
                    ? input.offset
                    : undefined;
        const end =
            typeof input.EndLine === "number"
                ? input.EndLine
                : typeof input.end_line === "number"
                  ? input.end_line
                  : typeof input.limit === "number" && start !== undefined
                    ? start + input.limit
                    : undefined;
        if (start !== undefined || end !== undefined) {
            chips.push({
                label: "Lines",
                value:
                    start !== undefined && end !== undefined
                        ? `L${start}–L${end}`
                        : start !== undefined
                          ? `from L${start}`
                          : `up to L${end}`,
            });
        }
        return chips;
    }

    if (category === "search") {
        const query =
            typeof input.pattern === "string"
                ? input.pattern
                : typeof input.query === "string"
                  ? input.query
                  : typeof input.Query === "string"
                    ? input.Query
                    : typeof input.glob === "string"
                      ? input.glob
                      : undefined;
        if (query !== undefined) {
            chips.push({ label: "Query", value: query });
        }
        const scope =
            typeof input.path === "string"
                ? input.path
                : typeof input.SearchPath === "string"
                  ? input.SearchPath
                  : typeof input.directory === "string"
                    ? input.directory
                    : undefined;
        if (scope !== undefined) {
            chips.push({ label: "In", value: scope });
        }
        return chips;
    }

    if (category === "event_wait") {
        if (typeof input.match === "string") {
            chips.push({ label: "Match", value: input.match });
        }
        if (typeof input.timeoutMs === "number") {
            chips.push({ label: "Timeout", value: formatDurationMs(input.timeoutMs) });
        }
        if (Array.isArray(input.events)) {
            const described = input.events
                .map((ev) => {
                    if (!isJsonObject(ev)) {
                        return undefined;
                    }
                    const kind = typeof ev.kind === "string" ? ev.kind : "event";
                    if (kind === "task" && typeof ev.taskId === "string") {
                        return `task:${ev.taskId}${typeof ev.on === "string" ? ` (${ev.on})` : ""}`;
                    }
                    if (kind === "agent") {
                        const target =
                            typeof ev.agent === "string"
                                ? ev.agent
                                : typeof ev.threadId === "string"
                                  ? ev.threadId
                                  : "any";
                        return `agent:${target}${typeof ev.on === "string" ? ` (${ev.on})` : ""}`;
                    }
                    if (kind === "timer") {
                        if (typeof ev.cron === "string") return `cron:${ev.cron}`;
                        if (typeof ev.afterMs === "number")
                            return `timer:${formatDurationMs(ev.afterMs)}`;
                        if (typeof ev.at === "string") return `at:${ev.at}`;
                    }
                    if (kind === "channel" && typeof ev.channelId === "string") {
                        return `channel:${ev.channelId}`;
                    }
                    if (kind === "callback" && typeof ev.callbackId === "string") {
                        return `callback:${ev.callbackId}`;
                    }
                    if (kind === "board") {
                        return typeof ev.topic === "string" ? `board:${ev.topic}` : "board";
                    }
                    return kind;
                })
                .filter((s): s is string => s !== undefined);
            if (described.length > 0) {
                chips.push({ label: "Events", value: described.join(", ") });
            }
        }
        return chips;
    }

    if (category === "trigger") {
        if (typeof input.label === "string") {
            chips.push({ label: "Trigger", value: input.label });
        }
        if (typeof input.cronExpr === "string") {
            chips.push({ label: "Schedule", value: input.cronExpr });
        }
        if (typeof input.enabled === "boolean") {
            chips.push({ label: "State", value: input.enabled ? "enabled" : "disabled" });
        }
        if (typeof input.deliveryMode === "string") {
            chips.push({ label: "Delivery", value: input.deliveryMode });
        }
        if (typeof input.prompt === "string" && input.prompt.trim().length > 0) {
            const cleaned = input.prompt.replace(/\s+/gu, " ").trim();
            chips.push({
                label: "Prompt",
                value: cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned,
            });
        }
        return chips;
    }

    if (category === "channel") {
        const target =
            typeof input.channelId === "string"
                ? input.channelId
                : typeof input.bindingId === "string"
                  ? input.bindingId
                  : undefined;
        if (target !== undefined) {
            chips.push({ label: "Channel", value: target });
        }
        if (typeof input.chatId === "string") {
            chips.push({ label: "Chat", value: input.chatId });
        }
        const msg =
            typeof input.text === "string"
                ? input.text
                : typeof input.message === "string"
                  ? input.message
                  : undefined;
        if (msg !== undefined && msg.trim().length > 0) {
            const cleaned = msg.replace(/\s+/gu, " ").trim();
            chips.push({
                label: "Message",
                value: cleaned.length > 84 ? `${cleaned.slice(0, 83)}…` : cleaned,
            });
        }
        return chips;
    }

    // Generic MCP / other tool: show up to 4 concise scalar fields
    for (const [k, v] of Object.entries(input)) {
        if (chips.length >= 4) {
            break;
        }
        if (typeof v === "string" && v.trim().length > 0) {
            const cleaned = v.replace(/\s+/gu, " ").trim();
            chips.push({
                label: k,
                value: cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned,
            });
        } else if (typeof v === "number" || typeof v === "boolean") {
            chips.push({ label: k, value: String(v) });
        }
    }
    return chips;
}

function getStructuredHeaderPreview(
    category: SemanticToolKind,
    item: ToolCallStepItem,
): { primary: string; secondary?: string } {
    const input = item.input;
    if (category === "read") {
        const path = extractToolFilePath(input);
        let range: string | undefined;
        if (isJsonObject(input)) {
            const start =
                typeof input.StartLine === "number"
                    ? input.StartLine
                    : typeof input.start_line === "number"
                      ? input.start_line
                      : undefined;
            const end =
                typeof input.EndLine === "number"
                    ? input.EndLine
                    : typeof input.end_line === "number"
                      ? input.end_line
                      : undefined;
            if (start !== undefined && end !== undefined) {
                range = `L${start}–L${end}`;
            } else if (start !== undefined) {
                range = `L${start}+`;
            }
        }
        return { primary: path ?? item.toolName, secondary: range };
    }

    if (category === "search") {
        const preview = extractToolArgPreview(item.toolName, input);
        const scope = isJsonObject(input)
            ? typeof input.path === "string"
                ? input.path
                : typeof input.SearchPath === "string"
                  ? input.SearchPath
                  : undefined
            : undefined;
        return {
            primary: preview.length > 0 ? preview : item.toolName,
            secondary: scope !== undefined && scope !== preview ? scope : undefined,
        };
    }

    if (category === "event_wait" && isJsonObject(input)) {
        const count = Array.isArray(input.events) ? input.events.length : 0;
        const mode = typeof input.match === "string" ? input.match : "any";
        return {
            primary:
                count > 0
                    ? `Wait for ${mode} of ${count} ${count === 1 ? "event" : "events"}`
                    : item.toolName,
            secondary:
                typeof input.timeoutMs === "number"
                    ? `timeout ${formatDurationMs(input.timeoutMs)}`
                    : undefined,
        };
    }

    if (category === "trigger" && isJsonObject(input)) {
        const label =
            typeof input.label === "string"
                ? input.label
                : typeof input.triggerId === "string"
                  ? input.triggerId
                  : item.toolName;
        return {
            primary: label,
            secondary: typeof input.cronExpr === "string" ? input.cronExpr : undefined,
        };
    }

    if (category === "channel" && isJsonObject(input)) {
        const target =
            typeof input.channelId === "string"
                ? input.channelId
                : typeof input.bindingId === "string"
                  ? input.bindingId
                  : item.toolName;
        const text =
            typeof input.text === "string"
                ? input.text.replace(/\s+/gu, " ").trim().slice(0, 60)
                : undefined;
        return { primary: target, secondary: text };
    }

    const fallbackPreview = extractToolArgPreview(item.toolName, input);
    return {
        primary: item.toolName,
        secondary: fallbackPreview.length > 0 ? fallbackPreview : undefined,
    };
}

function StructuredToolView({
    item,
    category,
    defaultExpanded = false,
    highlighted = false,
    onOpenFile,
}: SemanticToolViewProps & { category: SemanticToolKind }) {
    const isRunning = item.status === "running";
    const isFailed = item.status === "failed";
    const [expanded, setExpanded] = useState(defaultExpanded || isFailed);

    useEffect(() => {
        if (defaultExpanded || isFailed) {
            setExpanded(true);
        }
    }, [defaultExpanded, isFailed]);

    const header = useMemo(() => getStructuredHeaderPreview(category, item), [category, item]);
    const chips = useMemo(
        () => summarizeSpecialToolChips(category, item.input),
        [category, item.input],
    );
    const filePath = category === "read" ? extractToolFilePath(item.input) : undefined;
    const durationText = formatDurationMs(item.durationMs);
    const highlightClass = highlighted ? " step-item--highlighted" : "";

    return (
        <div
            className={`tool-semantic-item${isFailed ? " tool-semantic-item--failed" : ""}${highlightClass}`}
            data-item-id={item.id}
            data-tool-name={item.toolName}
            data-testid={`tool-item-${category}`}
        >
            <div className="tool-semantic-header-row">
                <button
                    type="button"
                    className="tool-semantic-header"
                    aria-expanded={expanded}
                    title={item.toolName}
                    onClick={() => setExpanded((prev) => !prev)}
                >
                    <span className="tool-semantic-header-left">
                        <ChevronRightIcon
                            size={11}
                            className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                        />
                        <SemanticCategoryIcon category={category} size={12} />
                        <span className="tool-semantic-path mono" dir="ltr">
                            {header.primary}
                        </span>
                        {header.secondary !== undefined ? (
                            <span className="tool-semantic-secondary mono" dir="ltr">
                                {header.secondary}
                            </span>
                        ) : null}
                    </span>
                    <span className="tool-semantic-header-right">
                        {isRunning ? (
                            <span className="tool-status-running">
                                <span className="thinking-pulse-dot" aria-hidden="true" />
                                <span>Running</span>
                            </span>
                        ) : null}
                        {durationText.length > 0 ? (
                            <span className="tool-duration mono tabular-nums">{durationText}</span>
                        ) : null}
                        {isFailed ? (
                            <Badge variant="rose" size="xs">
                                failed
                            </Badge>
                        ) : null}
                    </span>
                </button>
                {onOpenFile !== undefined && filePath !== undefined ? (
                    <button
                        type="button"
                        className="tool-open-file-btn"
                        title={`Open ${filePath}`}
                        aria-label={`Open ${filePath}`}
                        onClick={() => onOpenFile(filePath)}
                    >
                        <ArrowUpRightIcon size={12} />
                    </button>
                ) : null}
            </div>

            {expanded ? (
                <div className="tool-semantic-body">
                    {chips.length > 0 ? (
                        <div className="tool-kv-grid">
                            {chips.map((chip, idx) => (
                                <div key={`${chip.label}-${idx}`} className="tool-kv-chip">
                                    <span className="tool-kv-key">{chip.label}</span>
                                    <span className="tool-kv-val mono" dir="ltr">
                                        {chip.value}
                                    </span>
                                </div>
                            ))}
                        </div>
                    ) : null}

                    <ScrollableOutputViewport
                        output={item.output}
                        isRunning={isRunning}
                        error={item.error}
                        exitCode={item.exitCode}
                        emptyHint={
                            item.status === "completed" && chips.length === 0
                                ? "(completed)"
                                : undefined
                        }
                    />

                    <RawParametersToggle input={item.input} />
                </div>
            ) : null}
        </div>
    );
}

function SemanticToolCallView(props: SemanticToolViewProps) {
    const category = classifySemanticTool(props.item.toolName);
    if (category === "command") {
        return <ShellToolView {...props} />;
    }
    if (category === "edit") {
        return <FileEditToolView {...props} />;
    }
    return <StructuredToolView {...props} category={category} />;
}

interface ReasoningRowViewProps {
    item: ThinkingStepItem;
    highlighted?: boolean;
    timestampFormat?: TimestampFormatMode;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

function ReasoningRowView({
    item,
    highlighted = false,
    timestampFormat = "locale",
    onOpenFile,
    onRunCommand,
}: ReasoningRowViewProps) {
    const isStreaming = item.streaming === true;
    const [expanded, setExpanded] = useState(isStreaming || highlighted);
    const prevStreamingRef = useRef(isStreaming);

    useEffect(() => {
        const prev = prevStreamingRef.current;
        prevStreamingRef.current = isStreaming;
        if (isStreaming && !prev) {
            setExpanded(true);
        } else if (!isStreaming && prev && !highlighted) {
            setExpanded(false);
        }
    }, [isStreaming, highlighted]);

    useEffect(() => {
        if (highlighted) {
            setExpanded(true);
        }
    }, [highlighted]);

    const preview = extractReasoningPreview(item.text);
    const timeLabel = formatTimestamp(item.createdAt, timestampFormat);
    const highlightClass = highlighted ? " step-item--highlighted" : "";

    return (
        <div
            className={`process-reasoning-row${isStreaming ? " process-reasoning-row--streaming" : ""}${highlightClass}`}
            data-item-id={item.id}
            data-testid="reasoning-preview-row"
        >
            <button
                type="button"
                className="process-summary-line"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
            >
                <span className="process-summary-line-left">
                    <BrainIcon size={13} className="process-summary-icon" />
                    {isStreaming ? (
                        <span className="thinking-pulse-dot" aria-hidden="true" />
                    ) : null}
                    <span className="process-reasoning-preview">
                        {preview.length > 0 ? preview : isStreaming ? "Thinking..." : "Reasoning"}
                    </span>
                </span>
                <span className="process-summary-line-right">
                    {timeLabel.length > 0 ? (
                        <span className="process-summary-time tabular-nums">{timeLabel}</span>
                    ) : null}
                    <ChevronRightIcon
                        size={12}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>
            {expanded ? (
                <div
                    className={
                        isStreaming
                            ? "process-reasoning-body process-reasoning-body--live"
                            : "process-reasoning-body"
                    }
                >
                    <div className="step-thinking-md">
                        <MarkdownView
                            text={item.text}
                            streaming={isStreaming}
                            compact
                            onOpenFile={onOpenFile}
                            onRunCommand={onRunCommand}
                        />
                        {isStreaming ? (
                            <span className="streaming-cursor" aria-label="Streaming reasoning" />
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

function TasksSummaryRowView({ planSteps }: { planSteps: readonly ThreadPlanStep[] }) {
    const hasInProgress = planSteps.some((step) => step.status === "in_progress");
    const hasBlocked = planSteps.some((step) => step.status === "blocked");
    const [expanded, setExpanded] = useState(hasInProgress || hasBlocked);

    const doneCount = planSteps.filter((step) => step.status === "done").length;

    return (
        <div className="process-tasks-row" data-testid="process-tasks-row">
            <button
                type="button"
                className="process-summary-line"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
            >
                <span className="process-summary-line-left">
                    <ListChecksIcon size={13} className="process-summary-icon" />
                    <span className="process-summary-label tabular-nums">
                        Tasks {doneCount}/{planSteps.length}
                    </span>
                </span>
                <span className="process-summary-line-right">
                    <ChevronRightIcon
                        size={12}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>
            {expanded ? (
                <ul className="process-tasks-list" data-testid="process-tasks-list">
                    {planSteps.map((step) => (
                        <li
                            key={step.id}
                            className={`process-task-step process-task-step--${step.status}`}
                        >
                            <span className="process-task-glyph" aria-label={step.status}>
                                {step.status === "done" ? (
                                    <CheckIcon size={11} />
                                ) : step.status === "in_progress" ? (
                                    <span className="thinking-pulse-dot" aria-hidden="true" />
                                ) : step.status === "blocked" ? (
                                    <span className="process-task-blocked-mark" aria-hidden="true">
                                        !
                                    </span>
                                ) : (
                                    <span className="process-task-pending-dot" aria-hidden="true" />
                                )}
                            </span>
                            <span className="process-task-title">{step.title}</span>
                            {step.detail !== undefined && step.detail.trim().length > 0 ? (
                                <span className="process-task-detail">{step.detail}</span>
                            ) : null}
                        </li>
                    ))}
                </ul>
            ) : null}
        </div>
    );
}

interface ToolSubGroupViewProps {
    groupId: string;
    category: SemanticToolKind;
    label: string;
    items: readonly ToolCallStepItem[];
    isLatestActive: boolean;
    highlightedItemId?: string;
    onOpenFile?: (path: string, line?: number) => void;
}

function ToolSubGroupView({
    groupId,
    category,
    label,
    items,
    isLatestActive,
    highlightedItemId,
    onOpenFile,
}: ToolSubGroupViewProps) {
    const hasRunning = items.some((i) => i.status === "running");
    const hasFailed = items.some((i) => i.status === "failed");
    const containsHighlight =
        highlightedItemId !== undefined && items.some((i) => i.id === highlightedItemId);
    const shouldAutoExpand = isLatestActive || hasRunning || hasFailed || containsHighlight;

    const [expanded, setExpanded] = useState(shouldAutoExpand);
    const prevAutoRef = useRef(shouldAutoExpand);

    useEffect(() => {
        const prev = prevAutoRef.current;
        prevAutoRef.current = shouldAutoExpand;
        if (shouldAutoExpand && !prev) {
            setExpanded(true);
        }
    }, [shouldAutoExpand]);

    const failedCount = items.filter((i) => i.status === "failed").length;

    return (
        <div
            className={`tool-subgroup${hasFailed ? " tool-subgroup--failed" : ""}`}
            data-subgroup-id={groupId}
            data-testid={`tool-subgroup-${category}`}
        >
            <button
                type="button"
                className="tool-subgroup-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
            >
                <span className="tool-subgroup-left">
                    {category === "command" ? (
                        <span className="tool-shell-prompt-glyph" aria-hidden="true">
                            &gt;_
                        </span>
                    ) : (
                        <SemanticCategoryIcon category={category} size={13} />
                    )}
                    <span className="tool-subgroup-label">{label}</span>
                    {hasRunning ? <span className="thinking-pulse-dot" aria-hidden="true" /> : null}
                    {failedCount > 0 ? (
                        <Badge variant="rose" size="xs">
                            {failedCount} failed
                        </Badge>
                    ) : null}
                </span>
                <ChevronRightIcon
                    size={12}
                    className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                />
            </button>

            {expanded ? (
                <div className="tool-subgroup-body">
                    {items.map((toolItem, idx) => {
                        const isLast = idx === items.length - 1;
                        const autoExpandItem =
                            items.length === 1 ||
                            toolItem.status === "running" ||
                            toolItem.status === "failed" ||
                            highlightedItemId === toolItem.id ||
                            (isLatestActive && isLast);
                        return (
                            <SemanticToolCallView
                                key={toolItem.id}
                                item={toolItem}
                                defaultExpanded={autoExpandItem}
                                highlighted={highlightedItemId === toolItem.id}
                                onOpenFile={onOpenFile}
                            />
                        );
                    })}
                </div>
            ) : null}
        </div>
    );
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
    const [copiedMarkdown, setCopiedMarkdown] = useState(false);
    const copyTimerRef = useRef<number | null>(null);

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
                <ReasoningRowView
                    item={item}
                    highlighted={highlighted}
                    timestampFormat={timestampFormat}
                    onOpenFile={onOpenFile}
                    onRunCommand={onRunCommand}
                />
            );

        case "tool_call":
            return (
                <SemanticToolCallView
                    item={item}
                    highlighted={highlighted}
                    onOpenFile={onOpenFile}
                />
            );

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
                <div className={`process-approval-row${highlightClass}`} data-item-id={item.id}>
                    <span className="tool-semantic-header-left">
                        <ShieldAlertIcon size={12} style={{ color: "var(--accent-amber)" }} />
                        <span className="mono step-tool-name">{item.toolName}</span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </span>
                    <Badge variant={statusVariant} size="xs">
                        {item.decision ?? item.status}
                    </Badge>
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

export interface TurnProcessGroupProps {
    groupId: string;
    items: readonly StepItem[];
    isLive: boolean;
    turn?: TurnRecord;
    planSteps?: readonly ThreadPlanStep[];
    toolCallVisibility?: ToolCallVisibility;
    timestampFormat?: TimestampFormatMode;
    forceExpanded?: boolean;
    highlightedItemId?: string;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

export type TurnWorkGroupProps = TurnProcessGroupProps;
export type TurnFoldProps = TurnProcessGroupProps;

export function TurnProcessGroup({
    groupId,
    items,
    isLive,
    turn,
    planSteps,
    toolCallVisibility = "showAll",
    timestampFormat = "locale",
    forceExpanded = false,
    highlightedItemId,
    onJumpToPath,
    onOpenDiffTab,
    onOpenFile,
    onRunCommand,
}: TurnProcessGroupProps) {
    const visibleGroupItems = useMemo(() => {
        if (toolCallVisibility === "showAll") {
            return items;
        }
        return items.filter((entry) => {
            if (toolCallVisibility === "hideSuccessful") {
                return !(entry.kind === "tool_call" && entry.status === "completed");
            }
            if (toolCallVisibility === "hideAll") {
                return entry.kind !== "tool_call";
            }
            return false;
        });
    }, [items, toolCallVisibility]);

    const hasFailedTool = visibleGroupItems.some(
        (i) => i.kind === "tool_call" && i.status === "failed",
    );
    const isActive = isLive || isTurnActivelyRunning(turn);

    const [manualExpanded, setManualExpanded] = useState(isActive || hasFailedTool);
    const prevIsActiveRef = useRef<boolean>(isActive);
    const prevHasFailedToolRef = useRef<boolean>(hasFailedTool);

    const summaryRef = useRef<HTMLSpanElement | null>(null);
    const itemsRef = useRef(visibleGroupItems);
    itemsRef.current = visibleGroupItems;
    const turnRef = useRef(turn);
    turnRef.current = turn;

    useEffect(() => {
        const prevActive = prevIsActiveRef.current;
        prevIsActiveRef.current = isActive;
        if (isActive && !prevActive) {
            setManualExpanded(true);
        } else if (!isActive && prevActive && !hasFailedTool) {
            setManualExpanded(false);
        }
    }, [isActive, hasFailedTool]);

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

    const segments = useMemo(() => groupProcessSegments(visibleGroupItems), [visibleGroupItems]);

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
    const headerSummary = summarizeWorkGroup(visibleGroupItems, isActive, elapsedText);
    const semanticSummary = summarizeWorkGroupSemantic(visibleGroupItems);

    // Split leading thinking items into top summary rows so Codex-style summary stack appears at top without duplication.
    let leadingThinkingEnd = 0;
    while (
        leadingThinkingEnd < segments.length &&
        segments[leadingThinkingEnd].kind === "thinking"
    ) {
        leadingThinkingEnd += 1;
    }
    const leadingThinking = segments.slice(0, leadingThinkingEnd);
    const timelineSegments = segments.slice(leadingThinkingEnd);

    const hasNonThinkingActions = visibleGroupItems.some((entry) => entry.kind !== "thinking");
    const showActivitySummary = hasNonThinkingActions && semanticSummary.length > 0;
    const hasPlanSteps = planSteps !== undefined && planSteps.length > 0;

    let lastToolGroupIndex = -1;
    for (let i = timelineSegments.length - 1; i >= 0; i -= 1) {
        if (timelineSegments[i].kind === "tool_group") {
            lastToolGroupIndex = i;
            break;
        }
    }

    return (
        <div
            className={`work-group turn-process-group${isActive ? " turn-process-group--live" : ""}`}
            data-testid="turn-work-group"
            data-group-id={groupId}
        >
            <button
                type="button"
                className={`work-group-toggle turn-process-toggle${isActive ? " work-group-toggle--live" : ""}`}
                aria-expanded={expanded}
                title={semanticSummary.length > 0 ? semanticSummary : headerSummary}
                onClick={() => setManualExpanded((prev) => !prev)}
            >
                <span className="work-group-primary">
                    {isActive ? <span className="status-dot status-dot--running" /> : null}
                    <span ref={summaryRef} className="work-group-summary">
                        {headerSummary}
                    </span>
                    <ChevronRightIcon
                        size={13}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>

            <div className={`accordion-panel${expanded ? " accordion-panel--open" : ""}`}>
                <div className="accordion-panel-inner">
                    {expanded ? (
                        <div className="work-group-body turn-process-body">
                            {leadingThinking.length > 0 || hasPlanSteps || showActivitySummary ? (
                                <div className="process-summary-stack">
                                    {leadingThinking.map((seg) =>
                                        seg.kind === "thinking" ? (
                                            <ReasoningRowView
                                                key={seg.item.id}
                                                item={seg.item}
                                                highlighted={highlightedItemId === seg.item.id}
                                                timestampFormat={timestampFormat}
                                                onOpenFile={onOpenFile}
                                                onRunCommand={onRunCommand}
                                            />
                                        ) : null,
                                    )}
                                    {hasPlanSteps ? (
                                        <TasksSummaryRowView planSteps={planSteps} />
                                    ) : null}
                                    {showActivitySummary ? (
                                        <div
                                            className="process-activity-summary"
                                            data-testid="process-activity-summary"
                                        >
                                            <WrenchIcon
                                                size={13}
                                                className="process-summary-icon"
                                            />
                                            <span>{semanticSummary}</span>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}

                            {timelineSegments.length > 0 ? (
                                <div className="process-timeline">
                                    {timelineSegments.map((seg, segIdx) => {
                                        switch (seg.kind) {
                                            case "thinking":
                                                return (
                                                    <ReasoningRowView
                                                        key={seg.item.id}
                                                        item={seg.item}
                                                        highlighted={
                                                            highlightedItemId === seg.item.id
                                                        }
                                                        timestampFormat={timestampFormat}
                                                        onOpenFile={onOpenFile}
                                                        onRunCommand={onRunCommand}
                                                    />
                                                );
                                            case "commentary":
                                                return (
                                                    <div
                                                        key={seg.item.id}
                                                        className={`process-commentary${
                                                            highlightedItemId === seg.item.id
                                                                ? " step-item--highlighted"
                                                                : ""
                                                        }`}
                                                        data-item-id={seg.item.id}
                                                        data-testid="process-commentary"
                                                    >
                                                        <MarkdownView
                                                            text={seg.item.text}
                                                            streaming={seg.item.streaming === true}
                                                            compact
                                                            onOpenFile={onOpenFile}
                                                            onRunCommand={onRunCommand}
                                                        />
                                                        {seg.item.streaming === true ? (
                                                            <span
                                                                className="streaming-cursor"
                                                                aria-label="Streaming commentary"
                                                            />
                                                        ) : null}
                                                    </div>
                                                );
                                            case "tool_group":
                                                return (
                                                    <ToolSubGroupView
                                                        key={seg.id}
                                                        groupId={seg.id}
                                                        category={seg.category}
                                                        label={seg.label}
                                                        items={seg.items}
                                                        isLatestActive={
                                                            isActive &&
                                                            segIdx === lastToolGroupIndex
                                                        }
                                                        highlightedItemId={highlightedItemId}
                                                        onOpenFile={onOpenFile}
                                                    />
                                                );
                                            case "agent_event":
                                            case "diff_summary":
                                            case "approval":
                                                return (
                                                    <StepItemView
                                                        key={seg.item.id}
                                                        item={seg.item}
                                                        highlighted={
                                                            highlightedItemId === seg.item.id
                                                        }
                                                        timestampFormat={timestampFormat}
                                                        onJumpToPath={onJumpToPath}
                                                        onOpenDiffTab={onOpenDiffTab}
                                                        onOpenFile={onOpenFile}
                                                        onRunCommand={onRunCommand}
                                                    />
                                                );
                                        }
                                    })}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}

export const TurnWorkGroup = TurnProcessGroup;
export const TurnFold = TurnProcessGroup;
