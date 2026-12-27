import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Tag } from "../../ui/Primitives.js";
import { MarkdownView } from "../MarkdownView.js";

const CAT_ICONS: Record<Fmt.SemanticToolKind, typeof Ic.WrenchIcon> = {
    shell: Ic.TerminalIcon,
    file_read: Ic.FileIcon,
    file_edit: Ic.FileDiffIcon,
    search: Ic.SearchIcon,
    event_wait: Ic.ClockIcon,
    trigger: Ic.ClockIcon,
    channel: Ic.MessageSquareIcon,
    other: Ic.WrenchIcon,
};

export function CategoryIcon({
    category,
    size = 13,
}: {
    category: Fmt.SemanticToolKind;
    size?: number;
}) {
    const Icon = CAT_ICONS[category] ?? Ic.WrenchIcon;
    return <Icon size={size} />;
}

export function DiffStats({
    add,
    del,
    hideZero,
}: {
    add: number;
    del: number;
    hideZero?: boolean;
}) {
    if (hideZero && add <= 0 && del <= 0) return null;
    return (
        <span className="diff-stats tabular-nums">
            {(!hideZero || add > 0) && <span className="diff-add-stat">+{add}</span>}
            {(!hideZero || del > 0) && <span className="diff-del-stat">-{del}</span>}
        </span>
    );
}

export function ShowMoreBtn(p: { expanded: boolean; hiddenCount: number; onToggle: () => void }) {
    const { t } = useI18n();
    return (
        <button type="button" className="tool-shell-show-more-btn" onClick={p.onToggle}>
            {p.expanded
                ? t("Show less")
                : t("Show more ({count} more lines)", { count: p.hiddenCount })}
        </button>
    );
}

export function ScrollableOutputViewport(p: {
    output?: string;
    isRunning: boolean;
    error?: string;
    exitCode?: number;
    emptyHint?: string;
}) {
    const { t } = useI18n();
    const ref = useRef<HTMLPreElement | null>(null);
    const stickyRef = useRef(p.isRunning);

    useLayoutEffect(() => {
        const el = ref.current;
        if (el && p.isRunning && stickyRef.current) el.scrollTop = el.scrollHeight;
    }, [p.output, p.isRunning]);

    const nonZero = p.exitCode !== undefined && p.exitCode !== 0;
    return (
        <div className="tool-output-zone">
            {p.output ? (
                <div className="tool-output-viewport-wrap">
                    <pre
                        ref={ref}
                        className="tool-output-viewport"
                        dir="ltr"
                        data-testid="tool-output-viewport"
                        onScroll={() => {
                            const el = ref.current;
                            if (el)
                                stickyRef.current =
                                    el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                        }}
                    >
                        {p.output}
                    </pre>
                </div>
            ) : p.isRunning ? (
                <div className="tool-output-running" data-testid="tool-output-running">
                    <span className="thinking-pulse-dot" aria-hidden="true" />
                    <span>{t("Running...")}</span>
                </div>
            ) : !p.error && !nonZero && p.emptyHint ? (
                <div className="tool-output-empty">{p.emptyHint}</div>
            ) : null}
            {(nonZero || p.error) && (
                <div className="tool-output-error-box" dir="ltr">
                    {nonZero && (
                        <div className="tool-output-exit-label">
                            {t("Exit code {code}", { code: p.exitCode! })}
                        </div>
                    )}
                    {p.error && <pre className="tool-output-error-pre">{p.error}</pre>}
                </div>
            )}
        </div>
    );
}

export function RawParamsToggle({ input }: { input: C.JsonValue | undefined }) {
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

export function ToolRow(p: {
    item: C.ToolCallStepItem;
    testId: string;
    extraClass?: string;
    expanded: boolean;
    onToggle: () => void;
    left: ReactNode;
    right?: ReactNode;
    openFilePath?: string;
    onOpenFile?: (path: string) => void;
    highlighted?: boolean;
    children: ReactNode;
}) {
    const { t } = useI18n();
    const { item, expanded } = p;
    const failed = item.status === "failed";
    const dur = Fmt.formatDurationMs(item.durationMs);
    const hdr = (
        <button
            type="button"
            className="tool-semantic-header"
            aria-expanded={expanded}
            title={item.toolName}
            onClick={p.onToggle}
        >
            <span className="tool-semantic-header-left">
                <Ic.ChevronRightIcon
                    size={11}
                    className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                />
                {p.left}
            </span>
            <span className="tool-semantic-header-right">
                {p.right}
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
            className={`tool-semantic-item${p.extraClass ? ` ${p.extraClass}` : ""}${failed ? " tool-semantic-item--failed" : ""}${p.highlighted ? " step-item--highlighted" : ""}`}
            data-item-id={item.id}
            data-tool-name={item.toolName}
            data-testid={p.testId}
        >
            {p.openFilePath && p.onOpenFile ? (
                <div className="tool-semantic-header-row">
                    {hdr}
                    <button
                        type="button"
                        className="tool-open-file-btn"
                        title={`Open ${p.openFilePath}`}
                        aria-label={`Open ${p.openFilePath}`}
                        onClick={() => p.onOpenFile!(p.openFilePath!)}
                    >
                        <Ic.ArrowUpRightIcon size={12} />
                    </button>
                </div>
            ) : (
                hdr
            )}
            {expanded && p.children}
        </div>
    );
}

export function ReasoningRowView(p: {
    item: C.ThinkingStepItem;
    highlighted?: boolean;
    timestampFormat?: C.TimestampFormatMode;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}) {
    const { t } = useI18n();
    const { item, highlighted = false, timestampFormat = "locale" } = p;
    const streaming = item.streaming === true;
    const [expanded, setExpanded] = useState(streaming || highlighted);
    const prevRef = useRef(streaming);

    useEffect(() => {
        const prev = prevRef.current;
        prevRef.current = streaming;
        if (highlighted || (streaming && !prev)) setExpanded(true);
        else if (!streaming && prev) setExpanded(false);
    }, [streaming, highlighted]);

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
                onClick={() => setExpanded((x) => !x)}
            >
                <span className="process-summary-line-left">
                    <Ic.BrainIcon size={13} className="process-summary-icon" />
                    {streaming && <span className="thinking-pulse-dot" aria-hidden="true" />}
                    <span className="process-reasoning-preview">
                        {preview || t(streaming ? "Thinking..." : "Reasoning")}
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
                            onOpenFile={p.onOpenFile}
                            onRunCommand={p.onRunCommand}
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
