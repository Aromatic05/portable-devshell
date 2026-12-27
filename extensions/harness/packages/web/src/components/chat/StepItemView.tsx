import { formatEventMatcherSummary } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    lazy,
    memo,
    Suspense,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/transcript.css";
import type { BadgeVariant } from "../ui/Badge.js";
import * as Ic from "../ui/Icons.js";
import { Btn, Tag, useCopyFeedback } from "../ui/Primitives.js";
import { HighlightedCode, MarkdownView } from "./MarkdownView.js";

const LazyUiRenderView = lazy(() =>
    import("./UiRenderView.js").then((m) => ({ default: m.UiRenderView })),
);
const LazySandboxVisual = lazy(() =>
    import("./UiRenderView.js").then((m) => ({ default: m.SandboxVisual })),
);

function extractMcpAppHtml(output?: string): { html: string; title?: string } | undefined {
    if (!output || (!output.includes("text/html+mcp") && !output.includes("ui://")))
        return undefined;
    try {
        const p = JSON.parse(output) as Record<string, unknown>;
        for (const c of Array.isArray(p.contents) ? p.contents : Array.isArray(p) ? p : [p]) {
            if (!c || typeof c !== "object") continue;
            const r = c as Record<string, unknown>;
            const uri = typeof r.uri === "string" ? r.uri : "",
                html =
                    typeof r.text === "string"
                        ? r.text
                        : typeof r.html === "string"
                          ? r.html
                          : undefined;
            if (
                html &&
                (String(r.mimeType ?? "")
                    .toLowerCase()
                    .includes("text/html+mcp") ||
                    uri.startsWith("ui://"))
            )
                return { html, title: typeof r.title === "string" ? r.title : uri || "MCP App" };
        }
    } catch {
        /* non-JSON */
    }
    return undefined;
}

export interface StepItemViewProps {
    item: C.StepItem;
    turn?: C.TurnRecord;
    drivers?: readonly C.DriverStatusEntry[];
    showTurnFooter?: boolean;
    isLatestAssistant?: boolean;
    canRollback?: boolean;
    hasWorktree?: boolean;
    highlighted?: boolean;
    timestampFormat?: C.TimestampFormatMode;
    onJumpToPath: (path: string) => void;
    onOpenDiffTab: () => void;
    onRollbackTurn?: (turnId: string) => void;
    onForkFromTurn?: (turnId: string) => void;
    onEditFromTurn?: (turnId: string, text: string, restoreFiles: boolean) => void;
    onSendPrompt?: (prompt: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

const USER_COLLAPSE_CHARS = 800;
const USER_COLLAPSE_LINES = 14;
const ASSISTANT_COLLAPSE_CHARS = 2200;
const ASSISTANT_COLLAPSE_LINES = 40;

function exceedsCollapseThreshold(text: string, maxChars: number, maxLines: number): boolean {
    if (text.length > maxChars) return true;
    let lines = 1;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            lines += 1;
            if (lines > maxLines) return true;
        }
    }
    return false;
}

function CollapsibleMessage({
    kind,
    canCollapse,
    collapsed,
    expandLabel,
    collapseLabel,
    onToggle,
    children,
}: {
    kind: "user" | "assistant";
    canCollapse: boolean;
    collapsed: boolean;
    expandLabel: string;
    collapseLabel: string;
    onToggle: () => void;
    children: ReactNode;
}) {
    if (!canCollapse) return <>{children}</>;
    return (
        <>
            <div
                className={`step-msg-collapsible step-msg-collapsible--${kind}${collapsed ? " step-msg-collapsible--collapsed" : ""}`}
                data-collapsed={collapsed ? "true" : undefined}
            >
                {children}
                {collapsed && (
                    <div className={`step-msg-fade step-msg-fade--${kind}`} aria-hidden="true" />
                )}
            </div>
            <button
                type="button"
                className="step-msg-collapse-toggle"
                data-testid="message-collapse-toggle"
                aria-expanded={!collapsed}
                onClick={onToggle}
            >
                {collapsed ? expandLabel : collapseLabel}
            </button>
        </>
    );
}

const isObj = (v: C.JsonValue | undefined): v is Record<string, C.JsonValue> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const firstNum = (o: Record<string, C.JsonValue>, keys: readonly string[]) => {
    for (const k of keys) if (typeof o[k] === "number") return o[k];
    return undefined;
};
const firstStr = (o: Record<string, C.JsonValue>, keys: readonly string[]) => {
    for (const k of keys) if (typeof o[k] === "string" && o[k].trim()) return o[k];
    return undefined;
};
const trunc = (s: string, max: number) => {
    const c = s.replace(/\s+/gu, " ").trim();
    return c.length > max ? `${c.slice(0, max - 1)}…` : c;
};

function CategoryIcon({ category, size = 13 }: { category: Fmt.SemanticToolKind; size?: number }) {
    if (category === "shell") return <Ic.TerminalIcon size={size} />;
    if (category === "file_read") return <Ic.FileIcon size={size} />;
    if (category === "file_edit") return <Ic.FileDiffIcon size={size} />;
    if (category === "search") return <Ic.SearchIcon size={size} />;
    if (category === "event_wait" || category === "trigger") return <Ic.ClockIcon size={size} />;
    if (category === "channel") return <Ic.MessageSquareIcon size={size} />;
    return <Ic.WrenchIcon size={size} />;
}

function ScrollableOutputViewport({
    output,
    isRunning,
    error,
    exitCode,
    emptyHint,
}: {
    output?: string;
    isRunning: boolean;
    error?: string;
    exitCode?: number;
    emptyHint?: string;
}) {
    const { t } = useI18n();
    const ref = useRef<HTMLPreElement | null>(null);
    const stickyRef = useRef(isRunning);

    const onScroll = () => {
        const el = ref.current;
        if (!el) return;
        stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };

    useLayoutEffect(() => {
        const el = ref.current;
        if (el && isRunning && stickyRef.current) el.scrollTop = el.scrollHeight;
    }, [output, isRunning]);

    const nonZero = exitCode !== undefined && exitCode !== 0;
    return (
        <div className="tool-output-zone">
            {output ? (
                <div className="tool-output-viewport-wrap">
                    <pre
                        ref={ref}
                        className="tool-output-viewport"
                        dir="ltr"
                        data-testid="tool-output-viewport"
                        onScroll={onScroll}
                    >
                        {output}
                    </pre>
                </div>
            ) : isRunning ? (
                <div className="tool-output-running" data-testid="tool-output-running">
                    <span className="thinking-pulse-dot" aria-hidden="true" />
                    <span>{t("Running...")}</span>
                </div>
            ) : !error && !nonZero && emptyHint ? (
                <div className="tool-output-empty">{emptyHint}</div>
            ) : null}
            {(nonZero || error) && (
                <div className="tool-output-error-box" dir="ltr">
                    {nonZero && (
                        <div className="tool-output-exit-label">
                            {t("Exit code {code}", { code: exitCode })}
                        </div>
                    )}
                    {error && <pre className="tool-output-error-pre">{error}</pre>}
                </div>
            )}
        </div>
    );
}

function RawParamsToggle({ input }: { input: C.JsonValue | undefined }) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const fmt = useMemo(() => Fmt.formatJsonPayload(input), [input]);
    if (!fmt || fmt === "{}") return null;
    return (
        <div className="tool-raw-params">
            <button
                type="button"
                className="tool-raw-params-toggle"
                aria-expanded={open}
                onClick={() => setOpen((p) => !p)}
            >
                <Ic.ChevronRightIcon
                    size={11}
                    className={`chevron-rot${open ? " chevron-rot--open" : ""}`}
                />
                <span>{t("Raw parameters")}</span>
            </button>
            {open && (
                <pre className="payload-pre tool-raw-params-pre" dir="ltr">
                    {fmt}
                </pre>
            )}
        </div>
    );
}

function buildToolChips(
    cat: Fmt.SemanticToolKind,
    input: C.JsonValue | undefined,
): Array<[string, string]> {
    if (!isObj(input)) return [];
    const out: Array<[string, string]> = [];
    if (cat === "file_read") {
        const fp = Fmt.extractToolFilePath(input);
        if (fp) out.push(["File", fp]);
        const s = firstNum(input, ["StartLine", "start_line", "offset"]);
        const e =
            firstNum(input, ["EndLine", "end_line"]) ??
            (s !== undefined && typeof input.limit === "number" ? s + input.limit : undefined);
        if (s !== undefined || e !== undefined)
            out.push([
                "Lines",
                s !== undefined && e !== undefined
                    ? `L${s}–L${e}`
                    : s !== undefined
                      ? `from L${s}`
                      : `up to L${e}`,
            ]);
        return out;
    }
    if (cat === "search") {
        const q = firstStr(input, ["pattern", "query", "Query", "glob"]);
        const sc = firstStr(input, ["path", "SearchPath", "directory"]);
        if (q) out.push(["Query", q]);
        if (sc) out.push(["In", sc]);
        return out;
    }
    if (cat === "event_wait") {
        if (typeof input.match === "string") out.push(["Match", input.match]);
        if (typeof input.timeoutMs === "number")
            out.push(["Timeout", Fmt.formatDurationMs(input.timeoutMs)]);
        if (Array.isArray(input.events)) {
            const desc = input.events.filter(isObj).map(formatEventMatcherSummary);
            if (desc.length) out.push(["Events", desc.join(", ")]);
        }
        return out;
    }
    if (cat === "trigger") {
        if (typeof input.label === "string") out.push(["Trigger", input.label]);
        if (typeof input.cronExpr === "string") out.push(["Schedule", input.cronExpr]);
        if (typeof input.enabled === "boolean")
            out.push(["State", input.enabled ? "enabled" : "disabled"]);
        if (typeof input.deliveryMode === "string") out.push(["Delivery", input.deliveryMode]);
        if (typeof input.prompt === "string" && input.prompt.trim())
            out.push(["Prompt", trunc(input.prompt, 72)]);
        return out;
    }
    if (cat === "channel") {
        const tgt = firstStr(input, ["channelId", "bindingId"]);
        if (tgt) out.push(["Channel", tgt]);
        if (typeof input.chatId === "string") out.push(["Chat", input.chatId]);
        const msg = firstStr(input, ["text", "message"]);
        if (msg) out.push(["Message", trunc(msg, 84)]);
        return out;
    }
    for (const [k, v] of Object.entries(input)) {
        if (out.length >= 4) break;
        if (typeof v === "string" && v.trim()) out.push([k, trunc(v, 72)]);
        else if (typeof v === "number" || typeof v === "boolean") out.push([k, String(v)]);
    }
    return out;
}

function getStructuredPreview(
    cat: Fmt.SemanticToolKind,
    item: C.ToolCallStepItem,
): [string, string | undefined] {
    const inp = item.input;
    if (cat === "file_read") {
        const fp = Fmt.extractToolFilePath(inp);
        const s = isObj(inp) ? firstNum(inp, ["StartLine", "start_line"]) : undefined;
        const e = isObj(inp) ? firstNum(inp, ["EndLine", "end_line"]) : undefined;
        return [
            fp ?? item.toolName,
            s !== undefined && e !== undefined
                ? `L${s}–L${e}`
                : s !== undefined
                  ? `L${s}+`
                  : undefined,
        ];
    }
    if (cat === "search") {
        const prev = Fmt.extractToolArgPreview(item.toolName, inp);
        const sc = isObj(inp) ? firstStr(inp, ["path", "SearchPath"]) : undefined;
        return [prev || item.toolName, sc && sc !== prev ? sc : undefined];
    }
    if (cat === "event_wait" && isObj(inp)) {
        const n = Array.isArray(inp.events) ? inp.events.length : 0;
        const mode = typeof inp.match === "string" ? inp.match : "any";
        return [
            n > 0 ? `Wait for ${mode} of ${n} ${n === 1 ? "event" : "events"}` : item.toolName,
            typeof inp.timeoutMs === "number"
                ? `timeout ${Fmt.formatDurationMs(inp.timeoutMs)}`
                : undefined,
        ];
    }
    if (cat === "trigger" && isObj(inp))
        return [
            firstStr(inp, ["label", "triggerId"]) ?? item.toolName,
            typeof inp.cronExpr === "string" ? inp.cronExpr : undefined,
        ];
    if (cat === "channel" && isObj(inp))
        return [
            firstStr(inp, ["channelId", "bindingId"]) ?? item.toolName,
            typeof inp.text === "string" ? trunc(inp.text, 60) : undefined,
        ];
    const prev = Fmt.extractToolArgPreview(item.toolName, inp);
    return [item.toolName, prev || undefined];
}

function ToolRow({
    item,
    testId,
    extraClass = "",
    expanded,
    onToggle,
    left,
    right,
    openFilePath,
    onOpenFile,
    highlighted,
    children,
}: {
    item: C.ToolCallStepItem;
    testId: string;
    extraClass?: string;
    expanded: boolean;
    onToggle: () => void;
    left: ReactNode;
    right?: ReactNode;
    openFilePath?: string;
    onOpenFile?: (p: string) => void;
    highlighted?: boolean;
    children: ReactNode;
}) {
    const { t } = useI18n();
    const failed = item.status === "failed";
    const dur = Fmt.formatDurationMs(item.durationMs);
    const hdr = (
        <button
            type="button"
            className="tool-semantic-header"
            aria-expanded={expanded}
            title={item.toolName}
            onClick={onToggle}
        >
            <span className="tool-semantic-header-left">
                <Ic.ChevronRightIcon
                    size={11}
                    className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                />
                {left}
            </span>
            <span className="tool-semantic-header-right">
                {right}
                {dur && <span className="tool-duration mono tabular-nums">{dur}</span>}
                {(failed || (item.exitCode !== undefined && item.exitCode !== 0)) && (
                    <Tag variant="rose">
                        {item.exitCode !== undefined && item.exitCode !== 0
                            ? t("exit {code}", { code: item.exitCode })
                            : t("failed")}
                    </Tag>
                )}
            </span>
        </button>
    );
    return (
        <div
            className={`tool-semantic-item${extraClass ? ` ${extraClass}` : ""}${failed ? " tool-semantic-item--failed" : ""}${highlighted ? " step-item--highlighted" : ""}`}
            data-item-id={item.id}
            data-tool-name={item.toolName}
            data-testid={testId}
        >
            {openFilePath && onOpenFile ? (
                <div className="tool-semantic-header-row">
                    {hdr}
                    <button
                        type="button"
                        className="tool-open-file-btn"
                        title={`Open ${openFilePath}`}
                        aria-label={`Open ${openFilePath}`}
                        onClick={() => onOpenFile(openFilePath)}
                    >
                        <Ic.ArrowUpRightIcon size={12} />
                    </button>
                </div>
            ) : (
                hdr
            )}
            {expanded && children}
        </div>
    );
}

function SemanticToolCallView({
    item,
    defaultExpanded = false,
    highlighted = false,
    onOpenFile,
}: {
    item: C.ToolCallStepItem;
    defaultExpanded?: boolean;
    highlighted?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
}) {
    const { t } = useI18n();
    const cat = Fmt.classifySemanticTool(item.toolName);
    const running = item.status === "running";
    const failed = item.status === "failed";
    const [expanded, setExpanded] = useState(defaultExpanded || highlighted || failed);
    const [showMore, setShowMore] = useState(false);
    const { copied, copy } = useCopyFeedback(1400);
    const prevRef = useRef<C.ToolCallStatus>(item.status);

    useEffect(() => {
        const prev = prevRef.current;
        prevRef.current = item.status;
        if (item.status === "failed" && prev !== item.status) setExpanded(true);
    }, [item.status]);
    useEffect(() => {
        if (defaultExpanded || highlighted || failed) setExpanded(true);
    }, [defaultExpanded, highlighted, failed]);

    const runningTag = (label: string) =>
        running ? (
            <span className="tool-status-running">
                <span className="thinking-pulse-dot" aria-hidden="true" />
                <span>{label}</span>
            </span>
        ) : null;

    if (cat === "shell") {
        const cmd = Fmt.extractShellCommand(item.input).trim();
        const cmdLines = cmd ? cmd.split("\n") : [];
        const longCmd = cmdLines.length > 4;
        const shownCmd = longCmd && !showMore ? cmdLines.slice(0, 4).join("\n") : cmd;
        return (
            <ToolRow
                item={item}
                testId="shell-tool-item"
                extraClass="tool-semantic-item--shell"
                expanded={expanded}
                highlighted={highlighted}
                onToggle={() => setExpanded((p) => !p)}
                left={
                    <>
                        <span className="tool-shell-prompt-glyph" aria-hidden="true">
                            &gt;_
                        </span>
                        <span className="tool-semantic-preview mono" dir="ltr">
                            {cmd ? trunc(cmd, 97) : item.toolName}
                        </span>
                    </>
                }
                right={runningTag(t("Running"))}
            >
                <div className="tool-shell-card" data-testid="shell-tool-card">
                    <div className="tool-shell-cmd-box" dir="ltr">
                        <div className="tool-shell-cmd-row">
                            <span className="tool-shell-dollar" aria-hidden="true">
                                $
                            </span>
                            <pre className="tool-shell-cmd-pre">
                                <HighlightedCode content={shownCmd || item.toolName} lang="bash" />
                            </pre>
                            {cmd && (
                                <button
                                    type="button"
                                    className="tool-shell-copy-btn"
                                    aria-label={copied ? "Copied command" : "Copy command"}
                                    title={copied ? t("Copied") : t("Copy")}
                                    onClick={() => copy(cmd)}
                                >
                                    {copied ? (
                                        <Ic.CheckIcon size={11} />
                                    ) : (
                                        <Ic.CopyIcon size={11} />
                                    )}
                                </button>
                            )}
                        </div>
                        {longCmd && (
                            <button
                                type="button"
                                className="tool-shell-show-more-btn"
                                onClick={() => setShowMore((p) => !p)}
                            >
                                {showMore
                                    ? t("Show less")
                                    : t("Show more ({count} more lines)", {
                                          count: cmdLines.length - 4,
                                      })}
                            </button>
                        )}
                    </div>
                    <ScrollableOutputViewport
                        output={item.output}
                        isRunning={running}
                        error={item.error}
                        exitCode={item.exitCode}
                        emptyHint={item.status === "completed" ? t("(no output)") : undefined}
                    />
                </div>
            </ToolRow>
        );
    }

    if (cat === "file_edit") {
        const diff = Fmt.extractFileEditDiffLines(item.input);
        const filePath =
            diff.path ?? Fmt.extractToolArgPreview(item.toolName, item.input) ?? item.toolName;
        const longDiff = diff.lines.length > 40;
        const visible = longDiff && !showMore ? diff.lines.slice(0, 40) : diff.lines;
        return (
            <ToolRow
                item={item}
                testId="file-edit-tool-item"
                expanded={expanded}
                highlighted={highlighted}
                openFilePath={diff.path}
                onOpenFile={onOpenFile}
                onToggle={() => setExpanded((p) => !p)}
                left={
                    <>
                        <Ic.FileDiffIcon size={12} />
                        <span className="tool-semantic-path mono" dir="ltr">
                            {filePath}
                        </span>
                        {(diff.additions > 0 || diff.deletions > 0) && (
                            <span className="diff-stats tabular-nums">
                                {diff.additions > 0 && (
                                    <span className="diff-add-stat">+{diff.additions}</span>
                                )}
                                {diff.deletions > 0 && (
                                    <span className="diff-del-stat">-{diff.deletions}</span>
                                )}
                            </span>
                        )}
                    </>
                }
                right={runningTag(t("Editing"))}
            >
                <div className="tool-semantic-body">
                    {visible.length > 0 && (
                        <div className="tool-diff-preview" dir="ltr" data-testid="file-edit-diff">
                            {visible.map((l, idx) => (
                                <div
                                    key={idx}
                                    className={`tool-diff-line tool-diff-line--${l.kind}`}
                                >
                                    <span className="tool-diff-sign" aria-hidden="true">
                                        {l.kind === "add"
                                            ? "+"
                                            : l.kind === "del"
                                              ? "-"
                                              : l.kind === "hunk"
                                                ? ""
                                                : " "}
                                    </span>
                                    <span className="tool-diff-text">{l.content || " "}</span>
                                </div>
                            ))}
                            {longDiff && (
                                <button
                                    type="button"
                                    className="tool-shell-show-more-btn"
                                    onClick={() => setShowMore((p) => !p)}
                                >
                                    {showMore
                                        ? t("Show less")
                                        : t("Show more ({count} more lines)", {
                                              count: diff.lines.length - 40,
                                          })}
                                </button>
                            )}
                        </div>
                    )}
                    {(item.output || item.error || running) && (
                        <ScrollableOutputViewport
                            output={item.output}
                            isRunning={running}
                            error={item.error}
                            exitCode={item.exitCode}
                        />
                    )}
                    <RawParamsToggle input={item.input} />
                </div>
            </ToolRow>
        );
    }

    const [primary, secondary] = getStructuredPreview(cat, item);
    const chips = buildToolChips(cat, item.input);
    const filePath = cat === "file_read" ? Fmt.extractToolFilePath(item.input) : undefined;
    return (
        <ToolRow
            item={item}
            testId={`tool-item-${cat}`}
            expanded={expanded}
            highlighted={highlighted}
            openFilePath={filePath}
            onOpenFile={onOpenFile}
            onToggle={() => setExpanded((p) => !p)}
            left={
                <>
                    <CategoryIcon category={cat} size={12} />
                    <span className="tool-semantic-path mono" dir="ltr">
                        {primary}
                    </span>
                    {secondary && (
                        <span className="tool-semantic-secondary mono" dir="ltr">
                            {secondary}
                        </span>
                    )}
                </>
            }
            right={runningTag(t("Running"))}
        >
            <div className="tool-semantic-body">
                {chips.length > 0 && (
                    <div className="tool-kv-grid">
                        {chips.map(([k, v], i) => (
                            <div key={`${k}-${i}`} className="tool-kv-chip">
                                <span className="tool-kv-key">{t(k)}</span>
                                <span className="tool-kv-val mono" dir="ltr">
                                    {v}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
                <ScrollableOutputViewport
                    output={item.output}
                    isRunning={running}
                    error={item.error}
                    exitCode={item.exitCode}
                    emptyHint={
                        item.status === "completed" && !chips.length ? t("(completed)") : undefined
                    }
                />
                {(() => {
                    const app = extractMcpAppHtml(item.output);
                    return app ? (
                        <Suspense fallback={null}>
                            <LazySandboxVisual
                                node={{ type: "html", content: app.html, title: app.title }}
                                idKey={`mcpapp-${item.id}`}
                            />
                        </Suspense>
                    ) : null;
                })()}
                <RawParamsToggle input={item.input} />
            </div>
        </ToolRow>
    );
}

function ReasoningRowView({
    item,
    highlighted = false,
    timestampFormat = "locale",
    onOpenFile,
    onRunCommand,
}: {
    item: C.ThinkingStepItem;
    highlighted?: boolean;
    timestampFormat?: C.TimestampFormatMode;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}) {
    const { t } = useI18n();
    const streaming = item.streaming === true;
    const [expanded, setExpanded] = useState(streaming || highlighted);
    const prevRef = useRef(streaming);

    useEffect(() => {
        const prev = prevRef.current;
        prevRef.current = streaming;
        if (streaming && !prev) setExpanded(true);
        else if (!streaming && prev && !highlighted) setExpanded(false);
    }, [streaming, highlighted]);
    useEffect(() => {
        if (highlighted) setExpanded(true);
    }, [highlighted]);

    const preview = Fmt.extractReasoningPreview(item.text);
    const time = Fmt.formatTimestamp(item.createdAt, timestampFormat);
    return (
        <div
            className={`process-reasoning-row${streaming ? " process-reasoning-row--streaming" : ""}${highlighted ? " step-item--highlighted" : ""}`}
            data-item-id={item.id}
            data-testid="reasoning-preview-row"
        >
            <button
                type="button"
                className="process-summary-line"
                aria-expanded={expanded}
                onClick={() => setExpanded((p) => !p)}
            >
                <span className="process-summary-line-left">
                    <Ic.BrainIcon size={13} className="process-summary-icon" />
                    {streaming && <span className="thinking-pulse-dot" aria-hidden="true" />}
                    <span className="process-reasoning-preview">
                        {preview || (streaming ? t("Thinking...") : t("Reasoning"))}
                    </span>
                </span>
                <span className="process-summary-line-right">
                    {time && <span className="process-summary-time tabular-nums">{time}</span>}
                    <Ic.ChevronRightIcon
                        size={12}
                        className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                    />
                </span>
            </button>
            {expanded && (
                <div
                    className={`process-reasoning-body${streaming ? " process-reasoning-body--live" : ""}`}
                >
                    <div className="step-thinking-md">
                        <MarkdownView
                            text={item.text}
                            streaming={streaming}
                            compact
                            onOpenFile={onOpenFile}
                            onRunCommand={onRunCommand}
                        />
                        {streaming && (
                            <span className="streaming-cursor" aria-label="Streaming reasoning" />
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

const PLAN_STATUS_LABELS: Record<C.ThreadPlanStep["status"], string> = {
    pending: "Pending",
    in_progress: "In progress",
    done: "Done",
    blocked: "Blocked",
};

const AGENT_EVENT_LABELS: Record<C.AgentEventKind, string> = {
    spawned: "Spawned",
    completed: "Completed",
    failed: "Failed",
    interrupted: "Interrupted",
    message: "Message",
};

const APPROVAL_OUTCOME_LABELS: Record<C.ApprovalDecision | C.ApprovalStatus, string> = {
    approve: "Approved",
    approve_session: "Approved (session)",
    approve_rule: "Approved (rule)",
    approve_project_rule: "Approved (project)",
    deny: "Denied",
    pending: "Pending",
    approved: "Approved",
    denied: "Denied",
    expired: "Expired",
};

const NOTICE_LEVEL_LABELS: Record<C.SystemNoticeLevel, string> = {
    info: "Info",
    warning: "Warning",
    error: "Error",
};

const HANDOFF_REASON_LABELS: Record<C.HandoffReason, string> = {
    cache_expired: "Prompt cache expired",
    driver_switch: "Model or provider switched",
    overflow: "Context window overflow",
    fork: "Conversation forked",
    manual: "Manual handoff",
};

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

function ToolSubGroupView({
    groupId,
    category,
    label,
    items,
    isLatestActive,
    highlightedItemId,
    onOpenFile,
}: {
    groupId: string;
    category: Fmt.SemanticToolKind;
    label: string;
    items: readonly C.ToolCallStepItem[];
    isLatestActive: boolean;
    highlightedItemId?: string;
    onOpenFile?: (path: string, line?: number) => void;
}) {
    const { t } = useI18n();
    const running = items.some((i) => i.status === "running");
    const failedCount = items.filter((i) => i.status === "failed").length;
    const auto =
        isLatestActive ||
        running ||
        failedCount > 0 ||
        (highlightedItemId !== undefined && items.some((i) => i.id === highlightedItemId));
    const [expanded, setExpanded] = useState(auto);
    const prevAuto = useRef(auto);
    useEffect(() => {
        if (auto && !prevAuto.current) setExpanded(true);
        prevAuto.current = auto;
    }, [auto]);

    return (
        <div
            className={`tool-subgroup${failedCount > 0 ? " tool-subgroup--failed" : ""}`}
            data-subgroup-id={groupId}
            data-testid={`tool-subgroup-${category}`}
        >
            <button
                type="button"
                className="tool-subgroup-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((p) => !p)}
            >
                <span className="tool-subgroup-left">
                    {category === "shell" ? (
                        <span className="tool-shell-prompt-glyph" aria-hidden="true">
                            &gt;_
                        </span>
                    ) : (
                        <CategoryIcon category={category} size={13} />
                    )}
                    <span className="tool-subgroup-label">{label}</span>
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
                    {items.map((ti) => (
                        <SemanticToolCallView
                            key={ti.id}
                            item={ti}
                            defaultExpanded={highlightedItemId === ti.id || ti.status === "failed"}
                            highlighted={highlightedItemId === ti.id}
                            onOpenFile={onOpenFile}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

export const StepItemView = memo(function StepItemView({
    item,
    turn,
    drivers,
    showTurnFooter = false,
    isLatestAssistant = false,
    canRollback = false,
    hasWorktree = false,
    highlighted = false,
    timestampFormat = "locale",
    onJumpToPath,
    onOpenDiffTab,
    onRollbackTurn,
    onForkFromTurn,
    onEditFromTurn,
    onSendPrompt,
    onOpenFile,
    onRunCommand,
}: StepItemViewProps) {
    const { t } = useI18n();
    const { copied: copiedMd, copy: copyMd } = useCopyFeedback();
    const [editMenuOpen, setEditMenuOpen] = useState(false);
    const [confirmRollback, setConfirmRollback] = useState(false);
    const [msgExpanded, setMsgExpanded] = useState(false);
    const [handoffExpanded, setHandoffExpanded] = useState(false);
    useEffect(() => {
        if (highlighted) setMsgExpanded(true);
    }, [highlighted]);
    useEffect(() => {
        setConfirmRollback(false);
    }, [turn?.id, item.id, canRollback]);
    const hl = highlighted ? " step-item--highlighted" : "";

    switch (item.kind) {
        case "user_message": {
            const canCollapseUser = exceedsCollapseThreshold(
                item.text,
                USER_COLLAPSE_CHARS,
                USER_COLLAPSE_LINES,
            );
            const userCollapsed = canCollapseUser && !msgExpanded && !highlighted;
            return (
                <div className={`step-user${hl}`} data-item-id={item.id} dir="auto">
                    <div className="step-user-bubble">
                        <CollapsibleMessage
                            kind="user"
                            canCollapse={canCollapseUser}
                            collapsed={userCollapsed}
                            expandLabel={t("Show more")}
                            collapseLabel={t("Show less")}
                            onToggle={() => setMsgExpanded((p) => !p)}
                        >
                            <div className="step-user-text">{item.text}</div>
                        </CollapsibleMessage>
                        {item.attachments && item.attachments.length > 0 && (
                            <div className="step-user-attachments">
                                {item.attachments.map((a, i) => (
                                    <Tag key={`${a.name}-${i}`} mono>
                                        {a.name}
                                    </Tag>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className="step-user-footer">
                        {onEditFromTurn && (
                            <button
                                type="button"
                                className="step-user-edit-btn"
                                data-testid="user-edit-from-here-btn"
                                aria-label={t("Edit from here")}
                                title={t("Edit from here")}
                                aria-expanded={editMenuOpen}
                                onClick={() => setEditMenuOpen((p) => !p)}
                            >
                                <Ic.PencilIcon size={13} />
                            </button>
                        )}
                        <div className="step-user-meta tabular-nums">
                            {Fmt.formatTimestamp(item.createdAt, timestampFormat)}
                        </div>
                    </div>
                    {editMenuOpen && onEditFromTurn && (
                        <div className="step-edit-choice" data-testid="edit-from-here-popover">
                            <span className="step-edit-choice-label">
                                {t("Edit & resend from here:")}
                            </span>
                            <div className="step-edit-choice-actions">
                                <Btn
                                    size="xs"
                                    onClick={() => {
                                        setEditMenuOpen(false);
                                        onEditFromTurn(item.turnId, item.text, false);
                                    }}
                                >
                                    {t("Keep files (conversation only)")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    disabled={!hasWorktree}
                                    title={
                                        hasWorktree
                                            ? t(
                                                  "Restore worktree files to this turn checkpoint and resend",
                                              )
                                            : t(
                                                  "Restore files is only available in isolated Git worktree threads",
                                              )
                                    }
                                    onClick={() => {
                                        setEditMenuOpen(false);
                                        onEditFromTurn(item.turnId, item.text, true);
                                    }}
                                >
                                    {t("Restore files too")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => setEditMenuOpen(false)}
                                >
                                    {t("Cancel")}
                                </Btn>
                            </div>
                        </div>
                    )}
                </div>
            );
        }

        case "ui_render":
            return (
                <Suspense fallback={null}>
                    <LazyUiRenderView
                        item={item}
                        highlighted={highlighted}
                        onSendPrompt={onSendPrompt}
                        onOpenFile={onOpenFile}
                        onRunCommand={onRunCommand}
                    />
                </Suspense>
            );

        case "assistant_message": {
            const streaming = item.streaming === true;
            const time = Fmt.formatTimestamp(item.createdAt, timestampFormat);
            const showRestore = Boolean(showTurnFooter && turn?.checkpointRef && onRollbackTurn);
            const usage = !streaming && showTurnFooter ? turn?.tokenUsage : undefined;
            const durMs = turn?.finishedAt
                ? Math.max(0, Date.parse(turn.finishedAt) - Date.parse(turn.startedAt))
                : undefined;
            const validDur =
                durMs !== undefined && !Number.isNaN(durMs) && durMs > 0 ? durMs : undefined;
            const cachePct = usage
                ? Fmt.computeCacheHitPct(usage.inputTokens, usage.cachedTokens)
                : undefined;
            const tps =
                usage && usage.outputTokens > 0 && validDur && validDur > 200
                    ? Math.round(usage.outputTokens / (validDur / 1000))
                    : undefined;
            const showTel = Boolean(
                usage && (cachePct !== undefined || (tps && tps > 0) || validDur),
            );
            const canCollapseAssistant =
                !streaming &&
                !isLatestAssistant &&
                exceedsCollapseThreshold(
                    item.text,
                    ASSISTANT_COLLAPSE_CHARS,
                    ASSISTANT_COLLAPSE_LINES,
                );
            const assistantCollapsed = canCollapseAssistant && !msgExpanded && !highlighted;

            return (
                <div
                    className={`step-assistant${hl}`}
                    data-item-id={item.id}
                    data-streaming={streaming ? "true" : undefined}
                >
                    <CollapsibleMessage
                        kind="assistant"
                        canCollapse={canCollapseAssistant}
                        collapsed={assistantCollapsed}
                        expandLabel={t("Show full response")}
                        collapseLabel={t("Collapse")}
                        onToggle={() => setMsgExpanded((p) => !p)}
                    >
                        <MarkdownView
                            text={item.text}
                            streaming={streaming}
                            onOpenFile={onOpenFile}
                            onRunCommand={onRunCommand}
                        />
                    </CollapsibleMessage>
                    {streaming && <span className="streaming-cursor" aria-label="Streaming" />}
                    {(!streaming || showRestore) && (
                        <div className="step-assistant-footer">
                            <div
                                className={`step-assistant-actions${copiedMd || showRestore ? " step-assistant-actions--visible" : ""}`}
                            >
                                {!streaming && item.text && (
                                    <button
                                        type="button"
                                        className={`step-assistant-action-btn${copiedMd ? " step-assistant-action-btn--copied" : ""}`}
                                        aria-label={
                                            copiedMd ? t("Copied markdown") : t("Copy markdown")
                                        }
                                        title={copiedMd ? t("Copied markdown") : t("Copy markdown")}
                                        onClick={() => copyMd(item.text)}
                                    >
                                        {copiedMd ? (
                                            <Ic.CheckIcon size={12} />
                                        ) : (
                                            <Ic.CopyIcon size={12} />
                                        )}
                                        <span>{copiedMd ? t("Copied") : t("Copy")}</span>
                                    </button>
                                )}
                                {showTurnFooter && turn && onForkFromTurn && (
                                    <button
                                        type="button"
                                        className="step-assistant-action-btn"
                                        data-testid="turn-fork-btn"
                                        title={t("Fork conversation from this turn")}
                                        onClick={() => onForkFromTurn(turn.id)}
                                    >
                                        <Ic.GitBranchIcon size={12} />
                                        <span>{t("Fork from here")}</span>
                                    </button>
                                )}
                                {showRestore &&
                                    turn &&
                                    onRollbackTurn &&
                                    (confirmRollback && canRollback ? (
                                        <span
                                            className="turn-restore-confirm"
                                            data-testid="turn-restore-confirm"
                                        >
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() => setConfirmRollback(false)}
                                            >
                                                {t("Cancel")}
                                            </Btn>
                                            <Btn
                                                size="xs"
                                                variant="danger"
                                                onClick={() => {
                                                    setConfirmRollback(false);
                                                    onRollbackTurn(turn.id);
                                                }}
                                            >
                                                {t("Confirm Restore")}
                                            </Btn>
                                        </span>
                                    ) : (
                                        <button
                                            type="button"
                                            className="turn-restore-btn"
                                            disabled={!canRollback}
                                            title={
                                                canRollback
                                                    ? t("Restore checkpoint {ref}", {
                                                          ref: turn.checkpointRef ?? "",
                                                      })
                                                    : t(
                                                          "Current driver does not support conversation rollback",
                                                      )
                                            }
                                            onClick={() => setConfirmRollback(true)}
                                        >
                                            <Ic.RotateCcwIcon size={12} />
                                            <span>{t("Restore checkpoint")}</span>
                                        </button>
                                    ))}
                            </div>
                            <div className="step-assistant-meta">
                                {showTel && usage && (
                                    <div
                                        className="step-turn-telemetry"
                                        data-testid="turn-telemetry"
                                    >
                                        {cachePct !== undefined && (
                                            <span
                                                className="turn-telemetry-pill turn-telemetry-pill--cache tabular-nums"
                                                title={`Prompt cache hit rate: ${cachePct}% (${Fmt.formatCompactNumber(usage.cachedTokens ?? 0)} cached)`}
                                            >
                                                {t("Cache {pct}%", { pct: cachePct })}
                                            </span>
                                        )}
                                        {tps !== undefined && tps > 0 && (
                                            <span
                                                className="turn-telemetry-pill tabular-nums"
                                                title={`${usage.outputTokens.toLocaleString()} output tokens`}
                                            >
                                                {tps} tok/s
                                            </span>
                                        )}
                                        {validDur !== undefined && (
                                            <span className="turn-telemetry-pill tabular-nums">
                                                {Fmt.formatDurationMs(validDur)}
                                            </span>
                                        )}
                                    </div>
                                )}
                                {!streaming && time && (
                                    <span className="step-assistant-time tabular-nums">{time}</span>
                                )}
                            </div>
                        </div>
                    )}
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
                <div className={`step-agent-event${hl}`} data-item-id={item.id}>
                    <div className="step-agent-event-main">
                        <Ic.UsersIcon size={13} style={{ color: "var(--text-muted)" }} />
                        <span className="step-source-tag mono">
                            {t(AGENT_EVENT_LABELS[item.eventKind] ?? item.eventKind)}
                        </span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </div>
                    <Btn dir="ltr" onClick={() => onJumpToPath(item.targetPath)}>
                        <span className="mono">{item.targetPath}</span>
                        <Ic.ArrowUpRightIcon size={12} />
                    </Btn>
                </div>
            );
        case "diff_summary": {
            const add = item.files.reduce((s, f) => s + f.additions, 0);
            const del = item.files.reduce((s, f) => s + f.deletions, 0);
            return (
                <div className={`step-diff-card${hl}`} data-item-id={item.id}>
                    <div className="step-diff-header">
                        <div className="step-diff-title">
                            <Ic.FileDiffIcon size={13} />
                            <span>
                                {t(
                                    item.files.length === 1
                                        ? "{count} file changed"
                                        : "{count} files changed",
                                    {
                                        count: item.files.length,
                                    },
                                )}
                            </span>
                            <span className="diff-stats tabular-nums">
                                <span className="diff-add-stat">+{add}</span>
                                <span className="diff-del-stat">-{del}</span>
                            </span>
                        </div>
                        <Btn onClick={onOpenDiffTab}>
                            {t("Inspect Diff")} <Ic.ArrowUpRightIcon size={12} />
                        </Btn>
                    </div>
                    {item.files.slice(0, 6).map((f) => (
                        <div key={f.path} className="step-diff-file-row" dir="ltr">
                            <span className="step-diff-file-name">{f.path}</span>
                            <span className="diff-stats tabular-nums">
                                <span className="diff-add-stat">+{f.additions}</span>
                                <span className="diff-del-stat">-{f.deletions}</span>
                            </span>
                        </div>
                    ))}
                </div>
            );
        }
        case "approval": {
            const v: BadgeVariant =
                item.status === "approved"
                    ? "emerald"
                    : item.status === "denied"
                      ? "rose"
                      : "amber";
            return (
                <div className={`process-approval-row${hl}`} data-item-id={item.id}>
                    <span className="tool-semantic-header-left">
                        <Ic.ShieldAlertIcon size={12} style={{ color: "var(--accent-amber)" }} />
                        <span className="mono step-tool-name">{item.toolName}</span>
                        <span className="step-agent-summary">{item.summary}</span>
                    </span>
                    <Tag variant={v}>
                        {t(
                            APPROVAL_OUTCOME_LABELS[item.decision ?? item.status] ??
                                item.decision ??
                                item.status,
                        )}
                    </Tag>
                </div>
            );
        }
        case "system_notice": {
            if (item.handoff || item.id.startsWith("notice:handoff:")) {
                const meta = item.handoff;
                const fromDrv = meta
                    ? drivers?.find((d) => d.config.id === meta.fromDriverInstanceId)
                    : undefined;
                const toDrv = meta
                    ? drivers?.find((d) => d.config.id === meta.toDriverInstanceId)
                    : undefined;
                const fromHint = fromDrv
                    ? `${fromDrv.config.name} ${fromDrv.config.command ?? ""}`
                    : meta?.fromDriverInstanceId;
                const toHint = toDrv
                    ? `${toDrv.config.name} ${toDrv.config.command ?? ""}`
                    : meta?.toDriverInstanceId;
                return (
                    <div
                        className={`handoff-inline-wrap${hl}`}
                        data-item-id={item.id}
                        data-testid="handoff-completed-row"
                    >
                        <button
                            type="button"
                            className="handoff-inline-row handoff-inline-row--clickable"
                            aria-expanded={handoffExpanded}
                            title={t("Click to preview handoff context")}
                            onClick={() => setHandoffExpanded((p) => !p)}
                        >
                            <Ic.ArrowLeftRightIcon size={14} className="handoff-inline-icon" />
                            <span className="handoff-inline-label">{t("Context handed off")}</span>
                            {meta && (
                                <span className="handoff-inline-route">
                                    <span className="handoff-inline-endpoint">
                                        <Ic.ProviderGlyph
                                            driver={meta.fromDriverKind}
                                            hint={fromHint}
                                            accountTag={fromDrv?.config.accountTag}
                                            size={14}
                                        />
                                        <span>
                                            {Fmt.formatShortModelLabel(
                                                fromDrv,
                                                meta.fromModel,
                                                meta.fromDriverKind,
                                            )}
                                        </span>
                                    </span>
                                    <span className="handoff-inline-arrow" aria-hidden="true">
                                        →
                                    </span>
                                    <span className="handoff-inline-endpoint">
                                        <Ic.ProviderGlyph
                                            driver={meta.toDriverKind}
                                            hint={toHint}
                                            accountTag={toDrv?.config.accountTag}
                                            size={14}
                                        />
                                        <span>
                                            {Fmt.formatShortModelLabel(
                                                toDrv,
                                                meta.toModel,
                                                meta.toDriverKind,
                                            )}
                                        </span>
                                    </span>
                                </span>
                            )}
                        </button>
                        {handoffExpanded && (
                            <div
                                className="handoff-inline-preview"
                                data-testid="handoff-preview-panel"
                            >
                                {meta && (
                                    <div className="handoff-preview-meta">
                                        {t("Reason: {reason}", {
                                            reason: t(
                                                HANDOFF_REASON_LABELS[meta.reason] ?? meta.reason,
                                            ),
                                        })}
                                    </div>
                                )}
                                <pre className="handoff-preview-text">{item.text}</pre>
                            </div>
                        )}
                    </div>
                );
            }
            return (
                <div
                    className={`step-notice${item.level === "error" ? " step-notice--error" : item.level === "warning" ? " step-notice--warning" : ""}${hl}`}
                    data-item-id={item.id}
                >
                    <Tag
                        variant={
                            item.level === "error"
                                ? "rose"
                                : item.level === "warning"
                                  ? "amber"
                                  : "neutral"
                        }
                    >
                        {t(NOTICE_LEVEL_LABELS[item.level] ?? item.level)}
                    </Tag>
                    <span>{item.text}</span>
                </div>
            );
        }
    }
});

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
}
export type TurnWorkGroupProps = TurnProcessGroupProps;
export type TurnFoldProps = TurnProcessGroupProps;

export const TurnProcessGroup = memo(function TurnProcessGroup({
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
    const { locale } = useI18n();
    const visibleItems = useMemo(
        () =>
            toolCallVisibility === "showAll"
                ? items
                : items.filter((e) =>
                      toolCallVisibility === "hideSuccessful"
                          ? !(e.kind === "tool_call" && e.status === "completed")
                          : toolCallVisibility === "hideAll"
                            ? e.kind !== "tool_call"
                            : false,
                  ),
        [items, toolCallVisibility],
    );

    const hasFailed = visibleItems.some((i) => i.kind === "tool_call" && i.status === "failed");
    const isActive = isLive || Fmt.isTurnActivelyRunning(turn);
    const [manualExp, setManualExp] = useState(isActive || hasFailed);
    const prevActiveRef = useRef(isActive);
    const prevFailedRef = useRef(hasFailed);
    const summaryRef = useRef<HTMLSpanElement | null>(null);
    const itemsRef = useRef(visibleItems);
    itemsRef.current = visibleItems;
    const turnRef = useRef(turn);
    turnRef.current = turn;

    useEffect(() => {
        if (isActive && !prevActiveRef.current) setManualExp(true);
        else if (!isActive && prevActiveRef.current && !hasFailed) setManualExp(false);
        prevActiveRef.current = isActive;
    }, [isActive, hasFailed]);
    useEffect(() => {
        if (hasFailed && !prevFailedRef.current) setManualExp(true);
        prevFailedRef.current = hasFailed;
    }, [hasFailed]);

    useEffect(() => {
        if (!isActive || !visibleItems.length) return undefined;
        const tick = () => {
            if (!summaryRef.current) return;
            const ms = Fmt.computeWorkGroupElapsedMs(itemsRef.current, turnRef.current, Date.now());
            summaryRef.current.textContent = Fmt.summarizeWorkGroup(
                itemsRef.current,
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
        turn,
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
    let lastToolIdx = -1;
    for (let i = timeline.length - 1; i >= 0; i -= 1)
        if (timeline[i].kind === "tool_group") {
            lastToolIdx = i;
            break;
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
                title={semanticSummary || headerSummary}
                onClick={() => setManualExp((p) => !p)}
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
                                (planSteps?.length ?? 0) > 0 ||
                                showActivity) && (
                                <div className="process-summary-stack">
                                    {leadThinking.map((s) =>
                                        s.kind === "thinking" ? (
                                            <ReasoningRowView
                                                key={s.item.id}
                                                item={s.item}
                                                highlighted={highlightedItemId === s.item.id}
                                                timestampFormat={timestampFormat}
                                                onOpenFile={onOpenFile}
                                                onRunCommand={onRunCommand}
                                            />
                                        ) : null,
                                    )}
                                    {planSteps && planSteps.length > 0 && (
                                        <TasksSummaryRow planSteps={planSteps} />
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
                                    {timeline.map((s, idx) => {
                                        if (s.kind === "thinking")
                                            return (
                                                <ReasoningRowView
                                                    key={s.item.id}
                                                    item={s.item}
                                                    highlighted={highlightedItemId === s.item.id}
                                                    timestampFormat={timestampFormat}
                                                    onOpenFile={onOpenFile}
                                                    onRunCommand={onRunCommand}
                                                />
                                            );
                                        if (s.kind === "commentary")
                                            return (
                                                <div
                                                    key={s.item.id}
                                                    className={`process-commentary${highlightedItemId === s.item.id ? " step-item--highlighted" : ""}`}
                                                    data-item-id={s.item.id}
                                                    data-testid="process-commentary"
                                                >
                                                    <MarkdownView
                                                        text={s.item.text}
                                                        streaming={s.item.streaming === true}
                                                        compact
                                                        onOpenFile={onOpenFile}
                                                        onRunCommand={onRunCommand}
                                                    />
                                                    {s.item.streaming && (
                                                        <span
                                                            className="streaming-cursor"
                                                            aria-label="Streaming commentary"
                                                        />
                                                    )}
                                                </div>
                                            );
                                        if (s.kind === "tool_group")
                                            return (
                                                <ToolSubGroupView
                                                    key={s.id}
                                                    groupId={s.id}
                                                    category={s.category}
                                                    label={s.label}
                                                    items={s.items}
                                                    isLatestActive={isActive && idx === lastToolIdx}
                                                    highlightedItemId={highlightedItemId}
                                                    onOpenFile={onOpenFile}
                                                />
                                            );
                                        return (
                                            <StepItemView
                                                key={s.item.id}
                                                item={s.item}
                                                highlighted={highlightedItemId === s.item.id}
                                                timestampFormat={timestampFormat}
                                                onJumpToPath={onJumpToPath}
                                                onOpenDiffTab={onOpenDiffTab}
                                                onOpenFile={onOpenFile}
                                                onRunCommand={onRunCommand}
                                            />
                                        );
                                    })}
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
