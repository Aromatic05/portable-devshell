import type * as C from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import * as Fmt from "../../../lib/format.js";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { useCopyFeedback } from "../../ui/Primitives.js";
import { HighlightedCode } from "../MarkdownView.js";
import {
    buildToolChips,
    extractMcpAppHtml,
    getStructuredPreview,
    isTruncatedToolOutput,
    trunc,
} from "./ToolFormatters.js";
import {
    CategoryIcon,
    DiffStats,
    RawParamsToggle,
    ScrollableOutputViewport,
    ShowMoreBtn,
    ToolRow,
} from "./ToolRow.js";

const LazySandboxVisual = lazy(() =>
    import("../UiRenderView.js").then((m) => ({ default: m.SandboxVisual })),
);
const DIFF_SIGN: Record<string, string> = { add: "+", del: "-", hunk: "" };

export function SemanticToolCallView(p: {
    item: C.ToolCallStepItem;
    defaultExpanded?: boolean;
    highlighted?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
    onLoadFullItem?: (threadId: string, itemId: string) => Promise<C.StepItem | undefined>;
}) {
    const { t } = useI18n();
    const { item, defaultExpanded = false, highlighted = false, onOpenFile } = p;
    const cat = Fmt.classifySemanticTool(item.toolName);
    const running = item.status === "running";
    const failed = item.status === "failed";
    const [expanded, setExpanded] = useState(defaultExpanded || highlighted || failed);
    const [showMore, setShowMore] = useState(false);
    const [loadedOutput, setLoadedOutput] = useState<string | undefined>(undefined);
    const fetchedItemIdRef = useRef<string | undefined>(undefined);
    const onLoadFullItemRef = useRef(p.onLoadFullItem);
    onLoadFullItemRef.current = p.onLoadFullItem;
    const { copied, copy } = useCopyFeedback(1400);

    useEffect(() => {
        setLoadedOutput(undefined);
        fetchedItemIdRef.current = undefined;
    }, [item.id, item.threadId]);

    useEffect(() => {
        if (defaultExpanded || highlighted || failed) setExpanded(true);
    }, [defaultExpanded, highlighted, failed]);

    const needsFullOutput =
        expanded &&
        loadedOutput === undefined &&
        isTruncatedToolOutput(item) &&
        typeof onLoadFullItemRef.current === "function";

    useEffect(() => {
        if (!needsFullOutput || fetchedItemIdRef.current === item.id) return undefined;
        const loader = onLoadFullItemRef.current;
        if (!loader) return undefined;
        fetchedItemIdRef.current = item.id;
        let cancelled = false;
        let settled = false;
        void loader(item.threadId, item.id)
            .then((fullItem) => {
                settled = true;
                if (
                    !cancelled &&
                    fullItem &&
                    fullItem.kind === "tool_call" &&
                    typeof fullItem.output === "string" &&
                    fullItem.output !== item.output
                ) {
                    setLoadedOutput(fullItem.output);
                }
            })
            .catch(() => {
                settled = true;
                if (!cancelled && fetchedItemIdRef.current === item.id) {
                    fetchedItemIdRef.current = undefined;
                }
            });
        return () => {
            cancelled = true;
            if (!settled && fetchedItemIdRef.current === item.id) {
                fetchedItemIdRef.current = undefined;
            }
        };
    }, [needsFullOutput, item.id, item.threadId, item.output]);

    const effectiveOutput = loadedOutput ?? item.output;

    const toggle = () => setExpanded((x) => !x);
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
                onToggle={toggle}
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
                                    title={t(copied ? "Copied" : "Copy")}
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
                            <ShowMoreBtn
                                expanded={showMore}
                                hiddenCount={cmdLines.length - 4}
                                onToggle={() => setShowMore((x) => !x)}
                            />
                        )}
                    </div>
                    <ScrollableOutputViewport
                        output={effectiveOutput}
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
                onToggle={toggle}
                left={
                    <>
                        <Ic.FileDiffIcon size={12} />
                        <span className="tool-semantic-path mono" dir="ltr">
                            {filePath}
                        </span>
                        <DiffStats add={diff.additions} del={diff.deletions} hideZero />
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
                                        {DIFF_SIGN[l.kind] ?? " "}
                                    </span>
                                    <span className="tool-diff-text">{l.content || " "}</span>
                                </div>
                            ))}
                            {longDiff && (
                                <ShowMoreBtn
                                    expanded={showMore}
                                    hiddenCount={diff.lines.length - 40}
                                    onToggle={() => setShowMore((x) => !x)}
                                />
                            )}
                        </div>
                    )}
                    {(effectiveOutput || item.error || running) && (
                        <ScrollableOutputViewport
                            output={effectiveOutput}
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
    const mcpApp = extractMcpAppHtml(effectiveOutput);
    return (
        <ToolRow
            item={item}
            testId={`tool-item-${cat}`}
            expanded={expanded}
            highlighted={highlighted}
            openFilePath={cat === "file_read" ? Fmt.extractToolFilePath(item.input) : undefined}
            onOpenFile={onOpenFile}
            onToggle={toggle}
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
                    output={effectiveOutput}
                    isRunning={running}
                    error={item.error}
                    exitCode={item.exitCode}
                    emptyHint={
                        item.status === "completed" && !chips.length ? t("(completed)") : undefined
                    }
                />
                {mcpApp && (
                    <Suspense fallback={null}>
                        <LazySandboxVisual
                            node={{ type: "html", content: mcpApp.html, title: mcpApp.title }}
                            idKey={`mcpapp-${item.id}`}
                        />
                    </Suspense>
                )}
                <RawParamsToggle input={item.input} />
            </div>
        </ToolRow>
    );
}
