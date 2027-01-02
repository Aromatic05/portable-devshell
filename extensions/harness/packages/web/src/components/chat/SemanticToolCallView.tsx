import type {
    JsonObject,
    JsonValue,
    ReasoningItem,
    ToolCallItem,
    ToolResultItem,
} from "@portable-devshell/harness-contracts";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { useHarnessClient, useHarnessSelector, useI18n } from "../../context/HarnessContext.js";
import {
    classifySemanticTool,
    compactPreview,
    extractFileEditDiffLines,
    extractReasoningPreview,
    extractShellCommand,
    extractToolArgPreview,
    extractToolFilePath,
    firstStringField,
    formatDurationMs,
    formatJsonPayload,
    formatTimestamp,
    isJsonObject,
    stripToolPrefix,
    type SemanticToolCategory,
} from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import {
    ArrowUpRightIcon,
    BellIcon,
    BrainIcon,
    ChevronRightIcon,
    ClockIcon,
    FileDiffIcon,
    FileIcon,
    SearchIcon,
    TerminalIcon,
    UsersIcon,
    WrenchIcon,
    ZapIcon,
} from "../ui/Icons.js";
import { Btn, CopyButton, HighlightText, Tag } from "../ui/Primitives.js";
import { MarkdownView } from "./MarkdownView.js";

const UiRenderView = lazy(() =>
    import("./UiRenderView.js").then((m) => ({ default: m.UiRenderView })),
);

const OUTPUT_LINE_LIMIT = 40;
const UI_RENDER_TOOL_RE = /(?:^|[._:])ui_render$/iu;
const SUBAGENT_TOOL_RE =
    /^(?:invoke_subagent|agent_spawn|spawn_subagent|dispatch_subagent|subagent[._-](?:spawn|invoke|run|delegate))$/iu;

function safeParseJsonObj(raw: string | undefined): JsonObject | undefined {
    if (!raw?.trim().startsWith("{")) return undefined;
    try {
        const parsed = JSON.parse(raw) as unknown;
        return isJsonObject(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function normalizeUiNode(raw: JsonValue): JsonObject | undefined {
    if (!isJsonObject(raw)) return undefined;
    const rawKind = String(raw.kind ?? raw.type ?? "").toLowerCase();
    if (!rawKind) return undefined;
    const kids = Array.isArray(raw.children)
        ? raw.children.map(normalizeUiNode).filter((x): x is JsonObject => Boolean(x))
        : undefined;
    if (rawKind === "tabs" && Array.isArray(raw.tabs)) {
        const tabCards = raw.tabs.filter(isJsonObject).map((tb): JsonObject => ({
            kind: "card",
            ...(typeof tb.label === "string" ? { title: tb.label } : {}),
            children: Array.isArray(tb.children)
                ? tb.children.map(normalizeUiNode).filter((x): x is JsonObject => Boolean(x))
                : isJsonObject(tb.content)
                  ? [normalizeUiNode(tb.content)].filter((x): x is JsonObject => Boolean(x))
                  : [],
        }));
        return { kind: "stack", children: tabCards };
    }
    const kind =
        rawKind === "box"
            ? "stack"
            : rawKind === "heading"
              ? "text"
              : rawKind === "callout"
                ? "alert"
                : rawKind === "collapsible"
                  ? "card"
                  : rawKind;
    const out: Record<string, JsonValue> = { ...raw, kind };
    if (kids) out.children = kids;
    if (kind === "metric") {
        if (!out.title && typeof raw.label === "string") out.title = raw.label;
        if (!out.subtitle && typeof raw.delta === "string") out.subtitle = raw.delta;
    } else if (kind === "progress") {
        if (!out.title && typeof raw.label === "string") out.title = raw.label;
        if (typeof out.percent !== "number" && typeof raw.value === "number") {
            const max = typeof raw.max === "number" && raw.max > 0 ? raw.max : 100;
            out.percent = Math.round((raw.value / max) * 100);
        }
    } else if (kind === "table" && Array.isArray(raw.columns) && raw.columns.some(isJsonObject)) {
        const cols = raw.columns.filter(isJsonObject);
        out.columns = cols.map((c) => String(c.label ?? c.key ?? ""));
        if (Array.isArray(raw.rows)) {
            out.rows = raw.rows.map((r) =>
                isJsonObject(r)
                    ? cols.map((c) => {
                          const v = r[String(c.key ?? "")];
                          return v === undefined || typeof v === "object"
                              ? v == null
                                  ? null
                                  : JSON.stringify(v)
                              : v;
                      })
                    : Array.isArray(r)
                      ? r
                      : [],
            );
        }
    } else if (kind === "chart" && !Array.isArray(raw.series)) {
        const pts = Array.isArray(raw.data)
            ? raw.data
            : Array.isArray(raw.points)
              ? raw.points
              : [];
        out.series = pts.filter(isJsonObject).map((p) => ({
            label: String(p.label ?? p.name ?? p.x ?? ""),
            value: Number(p.value ?? p.y ?? 0),
        }));
    } else if ((kind === "code" || kind === "html" || kind === "svg") && !out.content) {
        const body = firstStringField(raw, ["code", "html", "svg", "text", "body"]);
        if (body) out.content = body;
    } else if ((kind === "alert" || kind === "text") && !out.text && typeof raw.body === "string") {
        out.text = raw.body;
    }
    return out;
}

function extractUiRenderSpec(
    call: ToolCallItem,
    result?: ToolResultItem,
): { readonly title?: string; readonly spec: JsonObject } | null {
    const candidates: (JsonObject | undefined)[] = [
        isJsonObject(call.input) && isJsonObject(call.input.spec) ? call.input.spec : undefined,
        isJsonObject(call.input) ? call.input : undefined,
        isJsonObject(result?.structured) && isJsonObject(result.structured.spec)
            ? result.structured.spec
            : undefined,
        isJsonObject(result?.structured) ? result.structured : undefined,
        safeParseJsonObj(result?.output),
    ];
    for (const raw of candidates) {
        if (!raw) continue;
        const inner = isJsonObject(raw.spec) ? raw.spec : raw;
        const root = inner.root ? normalizeUiNode(inner.root) : undefined;
        const nodes = Array.isArray(inner.nodes)
            ? inner.nodes.map(normalizeUiNode).filter((x): x is JsonObject => Boolean(x))
            : undefined;
        const selfNode =
            !root && !nodes && (inner.kind || inner.type) ? normalizeUiNode(inner) : undefined;
        const html = typeof inner.html === "string" ? inner.html : undefined;
        const svg = typeof inner.svg === "string" ? inner.svg : undefined;
        if (!root && !nodes?.length && !selfNode && !html && !svg) continue;
        const title = firstStringField(raw, ["title"]) ?? firstStringField(inner, ["title"]);
        const subtitle = firstStringField(inner, ["subtitle", "summary"]);
        const data = isJsonObject(inner.data)
            ? inner.data
            : isJsonObject(inner.state)
              ? inner.state
              : undefined;
        const spec: Record<string, JsonValue> = {
            ...(title ? { title } : {}),
            ...(subtitle ? { subtitle } : {}),
            ...(data ? { data } : {}),
            ...(root ? { root } : {}),
            ...(nodes?.length ? { nodes } : {}),
            ...(selfNode ? { root: selfNode } : {}),
            ...(html ? { html } : {}),
            ...(svg ? { svg } : {}),
        };
        return { ...(title ? { title } : {}), spec };
    }
    return null;
}

export function CategoryIcon({
    category,
    size = 13,
}: {
    readonly category: SemanticToolCategory;
    readonly size?: number;
}) {
    switch (category) {
        case "shell":
            return <TerminalIcon size={size} />;
        case "file_read":
            return <FileIcon size={size} />;
        case "file_edit":
            return <FileDiffIcon size={size} />;
        case "search":
            return <SearchIcon size={size} />;
        case "event_wait":
            return <ClockIcon size={size} />;
        case "trigger":
            return <ZapIcon size={size} />;
        case "channel":
            return <BellIcon size={size} />;
        default:
            return <WrenchIcon size={size} />;
    }
}

export function DiffStats({ add, del }: { readonly add: number; readonly del: number }) {
    if (add <= 0 && del <= 0) return null;
    return (
        <span className={`${styles.mono} ${styles.tabularNums}`} style={{ fontSize: 11 }}>
            {add > 0 && <span className={styles.toolOk}>+{add}</span>}
            {add > 0 && del > 0 && " "}
            {del > 0 && <span className={styles.toolErr}>-{del}</span>}
        </span>
    );
}

export function toolMatchesQuery(
    call: ToolCallItem,
    result: ToolResultItem | undefined,
    query?: string,
): boolean {
    const q = query?.trim().toLowerCase();
    if (!q) return false;
    if (call.toolName.toLowerCase().includes(q)) return true;
    if (extractToolArgPreview(call.toolName, call.input).toLowerCase().includes(q)) return true;
    if (call.input !== undefined && formatJsonPayload(call.input).toLowerCase().includes(q))
        return true;
    return Boolean(result?.output && result.output.toLowerCase().includes(q));
}

export const ReasoningRowView = memo(function ReasoningRowView({
    item,
    isStreaming = false,
    sessionId,
    findQuery,
}: {
    readonly item: ReasoningItem;
    readonly isStreaming?: boolean;
    readonly sessionId: string;
    readonly findQuery?: string;
}) {
    const { t } = useI18n();
    const detailsRef = useRef<HTMLDetailsElement | null>(null);
    const preview = useMemo(() => extractReasoningPreview(item.text), [item.text]);
    const time = formatTimestamp(item.createdAt);
    const q = findQuery?.trim().toLowerCase();
    const matched = Boolean(q && item.text.toLowerCase().includes(q));

    useEffect(() => {
        if ((isStreaming || matched) && detailsRef.current) detailsRef.current.open = true;
    }, [isStreaming, matched]);

    return (
        <details
            ref={detailsRef}
            open={isStreaming || matched || undefined}
            className={styles.reasoningRow}
            data-item-id={item.id}
            data-testid="reasoning-row"
        >
            <summary className={styles.processSummaryLine}>
                <span className={styles.processSummaryLineLeft}>
                    <BrainIcon size={13} className={styles.processSummaryIcon} />
                    {isStreaming && <span className={styles.thinkingPulseDot} aria-hidden="true" />}
                    <span className={styles.reasoningPreview}>
                        {preview ? (
                            <HighlightText text={preview} query={findQuery} />
                        ) : (
                            t(isStreaming ? "Thinking..." : "Reasoning")
                        )}
                    </span>
                </span>
                <span className={styles.processSummaryLineRight}>
                    {time && <span className={styles.processMetaHint}>{time}</span>}
                    <ChevronRightIcon size={12} className={styles.chevronRot} />
                </span>
            </summary>
            <div className={styles.reasoningBody}>
                <MarkdownView
                    content={item.text}
                    findQuery={findQuery}
                    sessionId={sessionId}
                    compact
                />
                {isStreaming && (
                    <span
                        className={styles.streamingCursor}
                        aria-label={t("Streaming reasoning")}
                    />
                )}
            </div>
        </details>
    );
});

function buildCategoryRows(
    category: SemanticToolCategory,
    input: JsonValue | undefined,
    t: (k: string) => string,
): readonly { readonly label: string; readonly value: string; readonly mono?: boolean }[] {
    if (!isJsonObject(input)) return [];
    const f = (...keys: string[]) => firstStringField(input, keys);
    const rows: { readonly label: string; readonly value: string; readonly mono?: boolean }[] = [];
    const push = (label: string, val?: string, mono = false) => {
        if (val?.trim()) rows.push({ label, value: val.trim(), mono });
    };
    if (category === "file_read") {
        const start = input.StartLine ?? input.startLine ?? input.offset;
        const end = input.EndLine ?? input.endLine ?? input.limit;
        if (typeof start === "number" || typeof end === "number")
            push(t("Lines"), `${start ?? 1}–${end ?? "∞"}`, true);
    } else if (category === "search") {
        push(t("Query"), f("pattern", "query", "Query", "glob", "Pattern"), true);
        push(t("In"), f("path", "SearchPath", "SearchDirectory", "dir", "directory"), true);
    } else if (category === "event_wait") {
        push(t("Match"), f("match") ?? "any", true);
        if (typeof input.timeoutMs === "number")
            push(t("Timeout"), formatDurationMs(input.timeoutMs), true);
        if (Array.isArray(input.events)) push(t("Events"), String(input.events.length), true);
    } else if (category === "trigger") {
        push(t("Trigger"), f("name", "label", "triggerId", "id"));
        push(
            t("Schedule"),
            f("cronExpr", "cronExpression") ??
                (typeof input.intervalMs === "number"
                    ? formatDurationMs(input.intervalMs)
                    : undefined),
            true,
        );
        push(t("Delivery"), f("deliveryMode", "action"));
        push(t("Prompt"), f("prompt"));
    } else if (category === "channel") {
        push(t("Channel"), f("channelId", "bindingId", "botId"), true);
        push(t("Chat"), f("chatId", "externalChatId"), true);
        if (input.asForward === true) push(t("Mode"), t("Forward Nodes (QQ)"));
        else if (input.asImage === true) push(t("Mode"), t("PNG Card Image"));
        else push(t("Delivery"), f("deliveryMode"));
        push(t("Emoji"), f("emoji"));
        push(t("Caption"), f("caption"));
        push(t("Message"), f("text", "message"));
    }
    return rows;
}

export interface SemanticToolCallViewProps {
    readonly call: ToolCallItem;
    readonly result?: ToolResultItem;
    readonly sessionId: string;
    readonly defaultExpanded?: boolean;
    readonly findQuery?: string;
}

export const SemanticToolCallView = memo(function SemanticToolCallView({
    call,
    result,
    sessionId,
    defaultExpanded = false,
    findQuery,
}: SemanticToolCallViewProps) {
    const { client, openFileInSheet } = useHarnessClient();
    const { t } = useI18n();

    const category = classifySemanticTool(call.toolName);
    const displayName = stripToolPrefix(call.toolName);
    const isError = call.status === "failed" || Boolean(result?.isError);
    const matched = toolMatchesQuery(call, result, findQuery);
    const isUiRender = UI_RENDER_TOOL_RE.test(displayName) || call.toolName.endsWith("__ui_render");
    const isSubagentCall = SUBAGENT_TOOL_RE.test(displayName);

    const resObj = useMemo(
        () =>
            (isJsonObject(result?.structured) ? result.structured : undefined) ??
            safeParseJsonObj(result?.output),
        [result?.structured, result?.output],
    );

    const hasCompanionUiRender = useHarnessSelector((s) => {
        if (!isUiRender || isError) return false;
        const items = s.server.itemsByThread[call.threadId]?.items;
        if (!items?.length) return false;
        const itemId = firstStringField(resObj, ["itemId"]);
        if (itemId && items.some((it) => it.kind === "ui_render" && it.id === itemId)) return true;
        return (
            resObj?.rendered === true &&
            items.some(
                (it) => it.kind === "ui_render" && (!call.turnId || it.turnId === call.turnId),
            )
        );
    });

    const uiRenderSpec = useMemo(
        () =>
            isUiRender && !isError && !hasCompanionUiRender
                ? extractUiRenderSpec(call, result)
                : null,
        [isUiRender, isError, hasCompanionUiRender, call, result],
    );

    const [view, setView] = useState<{
        readonly open: boolean;
        readonly showAll: boolean;
        readonly raw: boolean;
        readonly fullOutput?: string;
    }>(() => ({ open: defaultExpanded || isError || matched, showAll: false, raw: false }));

    useEffect(() => {
        if (matched || isError) setView((prev) => (prev.open ? prev : { ...prev, open: true }));
    }, [matched, isError]);

    const preview = useMemo(
        () => extractToolArgPreview(call.toolName, call.input),
        [call.toolName, call.input],
    );
    const filePath = useMemo(() => extractToolFilePath(call.input), [call.input]);
    const shellCmd = useMemo(
        () => (category === "shell" ? extractShellCommand(call.input) : ""),
        [category, call.input],
    );
    const editDiff = useMemo(
        () =>
            category === "file_edit"
                ? extractFileEditDiffLines(call.input, result?.output)
                : undefined,
        [category, call.input, result?.output],
    );
    const metaRows = useMemo(
        () => buildCategoryRows(category, call.input, t),
        [category, call.input, t],
    );
    const rawParams = useMemo(() => formatJsonPayload(call.input), [call.input]);

    const outputText = view.fullOutput ?? result?.output ?? "";
    const outputLines = useMemo(
        () => (outputText ? outputText.replace(/\r\n/gu, "\n").split("\n") : []),
        [outputText],
    );

    if (hasCompanionUiRender) {
        return null;
    }

    if (uiRenderSpec) {
        return (
            <div data-item-id={call.id} data-testid="tool-ui-render">
                <Suspense fallback={null}>
                    <UiRenderView title={uiRenderSpec.title} spec={uiRenderSpec.spec} />
                </Suspense>
            </div>
        );
    }

    if (isSubagentCall && !isError) {
        const inpObj = isJsonObject(call.input) ? call.input : undefined;
        const targetRef =
            firstStringField(resObj, [
                "threadId",
                "subagentThreadId",
                "id",
                "conversationId",
                "agentId",
                "externalId",
            ]) ?? firstStringField(inpObj, ["threadId", "agentId"]);
        const roleLabel =
            firstStringField(inpObj, [
                "displayName",
                "Role",
                "role",
                "segment",
                "name",
                "agentType",
                "TypeName",
            ]) ?? t("Subagent");
        const targetPath =
            firstStringField(resObj, ["path"]) ??
            `/${firstStringField(inpObj, ["segment", "Role", "role", "TypeName"]) ?? "subagent"}`;
        const summary = compactPreview(
            firstStringField(inpObj, ["Prompt", "prompt", "task", "description"]) ?? roleLabel,
            100,
        );
        return (
            <div
                className={styles.subagentCallCard}
                data-item-id={call.id}
                data-testid="subagent-tool-card"
            >
                <span className={styles.subagentCallMain}>
                    <UsersIcon size={13} className={styles.processSummaryIcon} />
                    <span className={styles.subagentCallBadge}>
                        {call.status === "running" ? t("Running") : t("Spawned")}
                    </span>
                    <span className={styles.subagentCallTitle}>
                        <HighlightText text={`${roleLabel}: ${summary}`} query={findQuery} />
                    </span>
                </span>
                <button
                    type="button"
                    className={styles.subagentCallLink}
                    dir="ltr"
                    onClick={() => {
                        client.openSheetPanel(sessionId, "subagents");
                        if (targetRef) {
                            const threads = client.store.getState().server.threads;
                            const resolved =
                                threads[targetRef]?.id ??
                                Object.values(threads).find(
                                    (th) =>
                                        th.sessionId === sessionId &&
                                        th.backing.kind === "projected" &&
                                        th.backing.externalId === targetRef,
                                )?.id ??
                                targetRef;
                            client.setSheetState(sessionId, { selectedSubagentId: resolved });
                        }
                    }}
                >
                    <span className="h-mono h-ellipsis">{targetPath}</span>
                    <ArrowUpRightIcon size={12} />
                </button>
            </div>
        );
    }
    const hiddenLines =
        !isError && !view.showAll && outputLines.length > OUTPUT_LINE_LIMIT
            ? outputLines.length - OUTPUT_LINE_LIMIT
            : 0;
    const shownOutput =
        hiddenLines > 0 ? outputLines.slice(0, OUTPUT_LINE_LIMIT).join("\n") : outputText;
    const exitCode =
        isJsonObject(result?.structured) && typeof result.structured.exitCode === "number"
            ? result.structured.exitCode
            : undefined;
    const primaryLabel =
        category === "shell"
            ? shellCmd
                ? compactPreview(shellCmd, 96)
                : displayName
            : preview
              ? compactPreview(preview, 96)
              : displayName;

    return (
        <div
            className={`${styles.toolSemanticItem}${view.open ? ` ${styles.toolSemanticItemOpen}` : ""}${isError ? ` ${styles.toolSemanticItemFailed}` : ""}`}
            data-item-id={call.id}
            data-tool-category={category}
            data-testid={`tool-call-${category}`}
        >
            <button
                type="button"
                className={styles.toolSemanticHeader}
                aria-expanded={view.open}
                title={call.toolName}
                onClick={() => setView((prev) => ({ ...prev, open: !prev.open }))}
            >
                <span className={styles.toolSemanticHeaderLeft}>
                    <ChevronRightIcon
                        size={11}
                        className={`${styles.chevronRot}${view.open ? ` ${styles.chevronRotOpen}` : ""}`}
                    />
                    <CategoryIcon category={category} size={12} />
                    <span className={`${styles.processSummaryText} ${styles.mono}`} dir="ltr">
                        <HighlightText text={primaryLabel} query={findQuery} />
                    </span>
                    {editDiff && <DiffStats add={editDiff.additions} del={editDiff.deletions} />}
                </span>
                <span className={styles.processSummaryLineRight}>
                    {typeof call.durationMs === "number" && call.durationMs > 0 && (
                        <span className={styles.processMetaHint}>
                            {formatDurationMs(call.durationMs)}
                        </span>
                    )}
                    {call.status === "running" ? (
                        <span className={styles.thinkingPulseDot} aria-label={t("Running")} />
                    ) : exitCode !== undefined && exitCode !== 0 ? (
                        <Tag variant="rose" mono>
                            {t("exit {code}", { code: exitCode })}
                        </Tag>
                    ) : isError ? (
                        <Tag variant="rose">{t("Failed")}</Tag>
                    ) : call.status === "cancelled" ? (
                        <span className={styles.processMetaHint}>{t("cancelled")}</span>
                    ) : null}
                </span>
            </button>

            {view.open && (
                <div className={styles.toolSemanticBody}>
                    {filePath && (category === "file_read" || category === "file_edit") && (
                        <div className={styles.toolKvGrid}>
                            <button
                                type="button"
                                className={styles.toolKvChip}
                                dir="ltr"
                                title={filePath}
                                onClick={() => openFileInSheet(sessionId, filePath)}
                            >
                                <span className={styles.detailsLabel}>{t("File")}</span>
                                <span className="h-mono h-ellipsis">
                                    <HighlightText text={filePath} query={findQuery} />
                                </span>
                            </button>
                        </div>
                    )}

                    {metaRows.length > 0 && (
                        <div className={styles.toolKvGrid}>
                            {metaRows.map((row) => (
                                <span key={row.label} className={styles.toolKvChip}>
                                    <span className={styles.detailsLabel}>{row.label}</span>
                                    <span className={row.mono ? styles.mono : undefined}>
                                        <HighlightText text={row.value} query={findQuery} />
                                    </span>
                                </span>
                            ))}
                        </div>
                    )}

                    {category === "shell" && shellCmd && (
                        <div className={styles.toolShellCmdBox} dir="ltr">
                            <span className={styles.toolShellPromptGlyph}>$ </span>
                            <pre className={styles.toolShellCmdPre}>
                                <HighlightText text={shellCmd} query={findQuery} />
                            </pre>
                            <CopyButton text={shellCmd} iconOnly iconSize={11} />
                        </div>
                    )}

                    {editDiff && editDiff.lines.length > 0 && (
                        <pre className={styles.toolOutputViewport} dir="ltr">
                            {editDiff.lines
                                .slice(0, view.showAll ? undefined : 80)
                                .map((ln, idx) => (
                                    <div
                                        key={idx}
                                        style={
                                            ln.kind === "add"
                                                ? {
                                                      background: "var(--diff-add-bg)",
                                                      color: "var(--diff-add-text)",
                                                  }
                                                : ln.kind === "del"
                                                  ? {
                                                        background: "var(--diff-del-bg)",
                                                        color: "var(--diff-del-text)",
                                                    }
                                                  : ln.kind === "hunk"
                                                    ? { color: "var(--accent-blue-text)" }
                                                    : undefined
                                        }
                                    >
                                        {ln.kind === "add"
                                            ? "+ "
                                            : ln.kind === "del"
                                              ? "- "
                                              : ln.kind === "context"
                                                ? "  "
                                                : ""}
                                        <HighlightText text={ln.content} query={findQuery} />
                                    </div>
                                ))}
                        </pre>
                    )}

                    {shownOutput ? (
                        isError ? (
                            <div className={styles.toolErrorBox} dir="ltr">
                                {exitCode !== undefined && exitCode !== 0 && (
                                    <div style={{ fontWeight: 600, marginBottom: 3 }}>
                                        {t("Exit code {code}", { code: exitCode })}
                                    </div>
                                )}
                                <pre className={styles.toolErrorPre}>
                                    <HighlightText text={shownOutput} query={findQuery} />
                                </pre>
                            </div>
                        ) : (
                            <>
                                <pre className={styles.toolOutputViewport} dir="ltr">
                                    <HighlightText text={shownOutput} query={findQuery} />
                                </pre>
                                {result?.truncated && !view.fullOutput && (
                                    <Btn
                                        variant="ghost"
                                        size="xs"
                                        onClick={() => {
                                            void client.threads
                                                .getItem({
                                                    threadId: result.threadId,
                                                    itemId: result.id,
                                                })
                                                .then((full) => {
                                                    if (
                                                        full.kind === "tool_result" &&
                                                        full.output
                                                    ) {
                                                        setView((prev) => ({
                                                            ...prev,
                                                            showAll: true,
                                                            fullOutput: full.output,
                                                        }));
                                                    }
                                                })
                                                .catch(() => {});
                                        }}
                                    >
                                        {t("Show full output")}
                                    </Btn>
                                )}
                                {hiddenLines > 0 && (
                                    <Btn
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                            setView((prev) => ({ ...prev, showAll: true }))
                                        }
                                    >
                                        {t("Show more ({count} more lines)", {
                                            count: hiddenLines,
                                        })}
                                    </Btn>
                                )}
                            </>
                        )
                    ) : (
                        !editDiff?.lines.length &&
                        call.status !== "running" && (
                            <span className={styles.processMetaHint}>
                                {result ? t("(no output)") : t("(completed)")}
                            </span>
                        )
                    )}

                    {rawParams && rawParams !== "{}" && (
                        <div className={styles.toolRawParams}>
                            <button
                                type="button"
                                className={styles.toolRawParamsToggle}
                                aria-expanded={view.raw}
                                onClick={() => setView((prev) => ({ ...prev, raw: !prev.raw }))}
                            >
                                <ChevronRightIcon
                                    size={11}
                                    className={`${styles.chevronRot}${view.raw ? ` ${styles.chevronRotOpen}` : ""}`}
                                />
                                <span>{t("Raw parameters")}</span>
                            </button>
                            {view.raw && (
                                <pre className={styles.toolRawParamsPre} dir="ltr">
                                    <HighlightText text={rawParams} query={findQuery} />
                                </pre>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
});
