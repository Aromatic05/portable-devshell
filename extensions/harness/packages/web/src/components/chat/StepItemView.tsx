import type { GitDiffFile, StepItem, Turn } from "@portable-devshell/harness-contracts";
import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { buildAttachmentUrl } from "../../lib/endpoint.js";
import {
    formatDurationMs,
    formatTimestamp,
    formatTokens,
    toReadyDraftAttachments,
} from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import {
    ArrowLeftRightIcon,
    ChevronRightIcon,
    CopyIcon,
    FileDiffIcon,
    GitBranchIcon,
    PaperclipIcon,
    PencilIcon,
    QuoteIcon,
    RotateCcwIcon,
    SparklesIcon,
} from "../ui/Icons.js";
import { Dialog } from "../ui/Dialog.js";
import { Btn, CopyButton, HighlightText } from "../ui/Primitives.js";
import { MarkdownView } from "./MarkdownView.js";
import {
    DiffStats,
    ReasoningRowView,
    SemanticToolCallView,
    toolMatchesQuery,
} from "./SemanticToolCallView.js";
import { TasksSummaryRow } from "./TurnProcessGroup.js";

const UiRenderView = lazy(() =>
    import("./UiRenderView.js").then((m) => ({ default: m.UiRenderView })),
);

export { SemanticToolCallView as ToolRowView, toolMatchesQuery };

function CollapsibleSummaryDivider({
    itemId,
    label,
    meta,
    summary,
    findQuery,
    sessionId,
    isHandoff = false,
}: {
    readonly itemId: string;
    readonly label: string;
    readonly meta?: string;
    readonly summary: string;
    readonly findQuery?: string;
    readonly sessionId: string;
    readonly isHandoff?: boolean;
}) {
    const detailsRef = useRef<HTMLDetailsElement | null>(null);
    const q = findQuery?.trim().toLowerCase();
    const matched = Boolean(q && summary.toLowerCase().includes(q));

    useEffect(() => {
        if (matched && detailsRef.current) detailsRef.current.open = true;
    }, [matched]);

    return (
        <details
            ref={detailsRef}
            open={matched || undefined}
            className={styles.compactNoticeWrap}
            data-item-id={itemId}
        >
            <summary className={styles.compactNoticeDivider}>
                <span className={styles.compactNoticeLine} aria-hidden="true" />
                <span className={styles.compactNoticePill}>
                    {isHandoff ? <ArrowLeftRightIcon size={12} /> : <SparklesIcon size={12} />}
                    <span>{label}</span>
                    {meta && <span className={styles.timingMeta}>{meta}</span>}
                    <ChevronRightIcon size={11} className={styles.chevronRot} />
                </span>
                <span className={styles.compactNoticeLine} aria-hidden="true" />
            </summary>
            <div className={styles.compactNoticeBody}>
                <MarkdownView
                    content={summary}
                    findQuery={findQuery}
                    sessionId={sessionId}
                    compact
                />
            </div>
        </details>
    );
}

export interface StepItemViewProps {
    readonly item: StepItem;
    readonly sessionId: string;
    readonly threadId: string;
    readonly turn?: Turn;
    readonly isStreaming?: boolean;
    readonly isLastAssistantInSegment?: boolean;
    readonly findQuery?: string;
}

function AttachmentImage({ url, name }: { readonly url: string; readonly name: string }) {
    const [failed, setFailed] = useState(false);
    const [lightboxOpen, setLightboxOpen] = useState(false);
    const { t } = useI18n();
    if (failed) {
        return (
            <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.attachmentPill}
            >
                <PaperclipIcon size={12} />
                {name}
            </a>
        );
    }
    return (
        <>
            <button
                type="button"
                style={{ padding: 0, border: "none", background: "transparent", cursor: "zoom-in" }}
                aria-label={name}
                onClick={() => setLightboxOpen(true)}
            >
                <img
                    src={url}
                    alt={name}
                    className={styles.attachmentThumb}
                    onError={() => setFailed(true)}
                />
            </button>
            {lightboxOpen && (
                <Dialog
                    open
                    title={name}
                    size="xl"
                    onClose={() => setLightboxOpen(false)}
                    footer={
                        <a
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="h-btn h-btn-secondary h-btn-sm"
                        >
                            {t("Open in new tab")}
                        </a>
                    }
                >
                    <div style={{ display: "flex", justifyContent: "center" }}>
                        <img
                            src={url}
                            alt={name}
                            style={{ maxWidth: "100%", maxHeight: "72vh", objectFit: "contain" }}
                        />
                    </div>
                </Dialog>
            )}
        </>
    );
}

function RollbackButton({
    sessionId,
    threadId,
    turn,
}: {
    readonly sessionId: string;
    readonly threadId: string;
    readonly turn: Turn;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const runAction = useRunAction();
    const [open, setOpen] = useState(false);
    const [restoreFiles, setRestoreFiles] = useState(true);
    const [diffs, setDiffs] = useState<readonly GitDiffFile[] | null>(null);
    const [loading, setLoading] = useState(false);
    const ref = turn.checkpointRef ?? "";

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setLoading(true);
        void client.workspace
            .gitDiff({ sessionId, threadId, ...(ref ? { baseRef: ref } : {}) })
            .then((files) => {
                if (!cancelled) {
                    setDiffs(files);
                    setLoading(false);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setDiffs([]);
                    setLoading(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [client.workspace, open, sessionId, threadId]);

    return (
        <>
            <button
                type="button"
                className={styles.assistantActionBtn}
                title={`${t("Restore checkpoint")} (${ref.slice(0, 8)})`}
                onClick={() => setOpen(true)}
            >
                <RotateCcwIcon size={12} />
                <span>{t("Restore checkpoint")}</span>
            </button>
            {open && (
                <Dialog
                    open
                    title={`${t("Restore checkpoint")} (${ref.slice(0, 8)})`}
                    size="sm"
                    onClose={() => setOpen(false)}
                    footer={
                        <>
                            <Btn size="sm" variant="ghost" onClick={() => setOpen(false)}>
                                {t("Cancel")}
                            </Btn>
                            <Btn
                                size="sm"
                                variant="danger"
                                onClick={() => {
                                    setOpen(false);
                                    void runAction(
                                        () =>
                                            client.threads.rollback({
                                                threadId,
                                                turnId: turn.id,
                                                restoreFiles,
                                            }),
                                        t("Restored checkpoint {ref}", { ref }),
                                    );
                                }}
                            >
                                {t("Confirm Restore")}
                            </Btn>
                        </>
                    }
                >
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                        <label
                            style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                fontSize: 12.5,
                            }}
                        >
                            <input
                                type="checkbox"
                                checked={restoreFiles}
                                onChange={(e) => setRestoreFiles(e.target.checked)}
                            />
                            <span>{t("Also restore workspace files to this checkpoint")}</span>
                        </label>
                        {restoreFiles && (
                            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                                {loading ? (
                                    t("Checking modified files...")
                                ) : !diffs || diffs.length === 0 ? (
                                    t("No file differences from this checkpoint.")
                                ) : (
                                    <ul
                                        style={{
                                            margin: 0,
                                            paddingLeft: 16,
                                            maxHeight: 180,
                                            overflow: "auto",
                                        }}
                                    >
                                        {diffs.map((f) => (
                                            <li
                                                key={f.path}
                                                style={{
                                                    fontFamily: "var(--font-mono)",
                                                    fontSize: 11.5,
                                                }}
                                            >
                                                {f.path} (+{f.additions} / -{f.deletions})
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </div>
                        )}
                    </div>
                </Dialog>
            )}
        </>
    );
}

export const StepItemView = memo(function StepItemView({
    item,
    sessionId,
    threadId,
    turn,
    isStreaming = false,
    isLastAssistantInSegment,
    findQuery,
}: StepItemViewProps) {
    const { client, endpoint, notify } = useHarness();
    const backing = useHarnessSelector((s) => s.server.threads[threadId]?.backing);
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const isProjected = backing?.kind === "projected";
    const canInteract = !isProjected || backing.capabilities.canInteract;

    switch (item.kind) {
        case "user_message": {
            const time = formatTimestamp(item.createdAt);
            return (
                <div className={styles.userRow} data-item-id={item.id}>
                    <div className={styles.userBubble}>
                        {item.steer && <div className={styles.steerTag}>{t("Steer")}</div>}
                        <div className={styles.userText}>
                            <HighlightText text={item.text} query={findQuery} />
                        </div>
                        {item.attachments && item.attachments.length > 0 && (
                            <div className={styles.attachmentRow}>
                                {item.attachments.map((att) => {
                                    const url = buildAttachmentUrl(endpoint, att.id, att.url);
                                    return att.mimeType.startsWith("image/") ? (
                                        <AttachmentImage key={att.id} url={url} name={att.name} />
                                    ) : (
                                        <a
                                            key={att.id}
                                            href={url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className={styles.attachmentPill}
                                        >
                                            <PaperclipIcon size={12} />
                                            {att.name}
                                        </a>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                    <div className={styles.userFooter}>
                        <div className={styles.msgActions}>
                            <button
                                type="button"
                                className={styles.msgActionBtn}
                                title={t("Copy")}
                                onClick={() => (
                                    void navigator.clipboard?.writeText(item.text),
                                    notify(t("Copied"), "success")
                                )}
                            >
                                <CopyIcon size={12} />
                            </button>
                            {!isProjected && item.turnId && (
                                <button
                                    type="button"
                                    className={styles.msgActionBtn}
                                    title={t("Edit")}
                                    onClick={() =>
                                        client.setDraftEditing(threadId, {
                                            editingTurnId: item.turnId,
                                            text: item.text,
                                            attachments: toReadyDraftAttachments(
                                                item.attachments,
                                                "edit",
                                            ),
                                        })
                                    }
                                >
                                    <PencilIcon size={12} />
                                </button>
                            )}
                            {canInteract && (
                                <button
                                    type="button"
                                    className={styles.msgActionBtn}
                                    title={t("Cite")}
                                    onClick={() =>
                                        client.setDraftQuote(threadId, {
                                            itemId: item.id,
                                            text: item.text.slice(0, 300),
                                            author: "user",
                                        })
                                    }
                                >
                                    <QuoteIcon size={12} />
                                </button>
                            )}
                        </div>
                        {time && <span className={styles.stepTime}>{time}</span>}
                    </div>
                </div>
            );
        }

        case "assistant_message": {
            const showFooter = Boolean(isLastAssistantInSegment && !isStreaming);
            const totalMs = showFooter
                ? (turn?.timing?.totalMs ??
                  (turn?.completedAt && turn?.startedAt
                      ? Math.max(0, Date.parse(turn.completedAt) - Date.parse(turn.startedAt))
                      : undefined))
                : undefined;
            const durText =
                typeof totalMs === "number" && Number.isFinite(totalMs) && totalMs > 0
                    ? totalMs < 1000
                        ? `${Math.round(totalMs)}ms`
                        : `${(totalMs / 1000).toFixed(1)}s`
                    : undefined;
            const time = !isStreaming ? formatTimestamp(item.createdAt) : "";
            const timingParts = (
                [
                    ["Startup", turn?.timing?.startupMs],
                    ["TTFT", turn?.timing?.ttftMs],
                    ["Generation", turn?.timing?.generationMs],
                    ["Tools", turn?.timing?.toolMs],
                ] as const
            )
                .filter(([, ms]) => typeof ms === "number" && ms >= 0)
                .map(([lbl, ms]) => `${t(lbl)}: ${formatDurationMs(ms)}`);
            const timingTooltip = timingParts.length ? timingParts.join(" · ") : undefined;
            const canFork = Boolean(showFooter && !isProjected && turn);
            const canRestore = Boolean(showFooter && !isProjected && turn?.checkpointRef);
            const forkLabel = locale === "zh" ? "从此处分叉" : "Fork from here";

            return (
                <div
                    className={styles.assistantBlock}
                    data-item-id={item.id}
                    data-streaming={isStreaming ? "true" : undefined}
                >
                    <MarkdownView content={item.text} findQuery={findQuery} sessionId={sessionId} />
                    {isStreaming && (
                        <span className={styles.streamingCursor} aria-label="Streaming response" />
                    )}
                    {!isStreaming && (
                        <div className={styles.assistantFooter}>
                            <div
                                className={`${styles.assistantActions}${showFooter ? ` ${styles.assistantActionsVisible}` : ""}`}
                            >
                                {item.text && (
                                    <CopyButton
                                        text={item.text}
                                        label={t("Copy")}
                                        copiedLabel={t("Copied")}
                                        ariaLabel={t("Copy markdown")}
                                        copiedAriaLabel={t("Copied markdown")}
                                        iconSize={12}
                                        className={styles.assistantActionBtn}
                                        copiedClass={styles.assistantActionBtnCopied}
                                    />
                                )}
                                {canFork && (
                                    <button
                                        type="button"
                                        className={styles.assistantActionBtn}
                                        data-testid="turn-fork-btn"
                                        title={forkLabel}
                                        onClick={() =>
                                            void runAction(async () => {
                                                const res = await client.sessions.fork({
                                                    sessionId,
                                                    threadId,
                                                    seq: item.seq,
                                                });
                                                client.navigate({
                                                    view: "chat",
                                                    sessionId: res.session.id,
                                                    threadId: res.thread.id,
                                                });
                                            })
                                        }
                                    >
                                        <GitBranchIcon size={12} />
                                        <span>{forkLabel}</span>
                                    </button>
                                )}
                                {canRestore && turn?.checkpointRef && (
                                    <RollbackButton
                                        sessionId={sessionId}
                                        threadId={threadId}
                                        turn={turn}
                                    />
                                )}
                            </div>
                            <div className={styles.assistantMeta}>
                                {durText && (
                                    <span className={styles.telemetryPill} title={timingTooltip}>
                                        {durText}
                                    </span>
                                )}
                                {time && <span className={styles.stepTime}>{time}</span>}
                            </div>
                        </div>
                    )}
                </div>
            );
        }

        case "reasoning":
            return (
                <ReasoningRowView
                    item={item}
                    isStreaming={isStreaming}
                    sessionId={sessionId}
                    findQuery={findQuery}
                />
            );

        case "tool_call":
            return <SemanticToolCallView call={item} sessionId={sessionId} findQuery={findQuery} />;

        case "tool_result":
            return (
                <div className={styles.toolSemanticItem} data-item-id={item.id}>
                    <div className={styles.toolSemanticHeader}>
                        <span className={styles.toolSemanticHeaderLeft}>
                            <span className={styles.toolName}>
                                <HighlightText text={item.toolName || "tool"} query={findQuery} />
                            </span>
                        </span>
                        <span className={item.isError ? styles.toolErr : styles.toolOk}>
                            {item.isError ? t("Failed") : t("Completed")}
                        </span>
                    </div>
                    <div className={styles.toolSemanticBody}>
                        <pre className={styles.toolOutputViewport} dir="ltr">
                            <HighlightText text={item.output ?? ""} query={findQuery} />
                        </pre>
                    </div>
                </div>
            );

        case "plan_update":
            return <TasksSummaryRow planSteps={item.steps} findQuery={findQuery} />;

        case "compaction":
            return (
                <CollapsibleSummaryDivider
                    itemId={item.id}
                    label={t("Context compacted")}
                    meta={
                        typeof item.tokensBefore === "number" &&
                        typeof item.tokensAfter === "number"
                            ? `${formatTokens(item.tokensBefore)} → ${formatTokens(item.tokensAfter)}`
                            : undefined
                    }
                    summary={item.summary}
                    findQuery={findQuery}
                    sessionId={sessionId}
                />
            );

        case "handoff":
            return (
                <CollapsibleSummaryDivider
                    itemId={item.id}
                    label={t("Context handoff")}
                    meta={item.handoff.reason}
                    summary={item.handoff.summary}
                    findQuery={findQuery}
                    sessionId={sessionId}
                    isHandoff
                />
            );

        case "ui_render":
            return (
                <Suspense fallback={null}>
                    <UiRenderView title={item.title} spec={item.spec} />
                </Suspense>
            );

        case "diff_summary": {
            const MAX_VISIBLE_FILES = 6;
            const totalAdd = item.files.reduce((sum, f) => sum + f.additions, 0);
            const totalDel = item.files.reduce((sum, f) => sum + f.deletions, 0);
            const renderFileRow = (f: (typeof item.files)[number]) => (
                <button
                    key={f.path}
                    type="button"
                    className={styles.diffSummaryRow}
                    onClick={() => client.openSheetPanel(sessionId, "diff")}
                >
                    <span className={styles.diffSummaryFileName}>
                        <HighlightText text={f.path} query={findQuery} />
                    </span>
                    <DiffStats add={f.additions} del={f.deletions} />
                </button>
            );
            return (
                <div className={styles.diffSummaryCard} data-item-id={item.id}>
                    <div className={styles.diffSummaryHeader}>
                        <span className={styles.diffSummaryTitle}>
                            <FileDiffIcon size={13} />
                            <span>
                                {t(
                                    item.files.length === 1
                                        ? "{count} file changed"
                                        : "{count} files changed",
                                    { count: item.files.length },
                                )}
                            </span>
                            <DiffStats add={totalAdd} del={totalDel} />
                        </span>
                        <button
                            type="button"
                            className={styles.assistantActionBtn}
                            onClick={() => client.openSheetPanel(sessionId, "diff")}
                        >
                            {t("Inspect Diff")}
                        </button>
                    </div>
                    {item.files.slice(0, MAX_VISIBLE_FILES).map(renderFileRow)}
                    {item.files.length > MAX_VISIBLE_FILES && (
                        <details className={styles.diffMoreDetails}>
                            <summary className={styles.diffMoreToggle}>
                                <ChevronRightIcon size={11} className={styles.chevronRot} />
                                <span>
                                    {locale === "zh"
                                        ? `展开其余 ${item.files.length - MAX_VISIBLE_FILES} 个文件`
                                        : `Show ${item.files.length - MAX_VISIBLE_FILES} more files`}
                                </span>
                            </summary>
                            {item.files.slice(MAX_VISIBLE_FILES).map(renderFileRow)}
                        </details>
                    )}
                </div>
            );
        }

        case "status_note":
            return (
                <div
                    className={`${styles.statusNote}${item.level === "warning" ? ` ${styles.statusWarn}` : ""}`}
                    data-item-id={item.id}
                >
                    <HighlightText text={item.text} query={findQuery} />
                </div>
            );

        case "error":
            return (
                <div className={styles.errorBox} role="alert" data-item-id={item.id}>
                    <HighlightText
                        text={`${item.code ? `[${item.code}] ` : ""}${item.message}`}
                        query={findQuery}
                    />
                </div>
            );
    }
});
