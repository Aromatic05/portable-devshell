import type {
    DiffCommentRecord,
    DiffFileRecord,
    VcsBranchInfo,
} from "@portable-devshell/harness-contracts";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { buildSplitDiffRows, parseUnifiedPatch, type ParsedDiffLine } from "../../lib/format.js";
import { inferLanguageFromPath, tokenizeLine } from "../../lib/syntax.js";
import "../../styles/panels.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    CopyIcon,
    FileDiffIcon,
    GitBranchIcon,
    MessageSquareIcon,
    PencilIcon,
    RefreshIcon,
    SendIcon,
    TrashIcon,
} from "../ui/Icons.js";
import { Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";

export type VcsBranchEntry = VcsBranchInfo;

export interface DiffPanelProps {
    threadId?: string;
    files: readonly DiffFileRecord[];
    comments: readonly DiffCommentRecord[];
    onAddComment: (
        threadId: string,
        filePath: string,
        line: number,
        body: string,
        sendToAgent: boolean,
    ) => void;
    onResolveComment?: (threadId: string, commentId: string, resolved: boolean) => void;
    onRefreshDiff?: (threadId: string) => void;
    vcsBranches?: readonly VcsBranchEntry[];
    compareBaseRef?: string;
    onChangeCompareBaseRef?: (baseRef: string | undefined) => void;
    onEditComment?: (threadId: string, commentId: string, body: string) => void;
    onDeleteComment?: (threadId: string, commentId: string) => void;
}

type DiffViewMode = "unified" | "split";

const HEAD_COMPARE_VALUE = "__head__";

function statusBadge(status: DiffFileRecord["status"]): { letter: string; variant: BadgeVariant } {
    switch (status) {
        case "added":
            return { letter: "A", variant: "emerald" };
        case "deleted":
            return { letter: "D", variant: "rose" };
        case "renamed":
            return { letter: "R", variant: "violet" };
        case "modified":
            return { letter: "M", variant: "amber" };
    }
}

function renderDiffCode(line: ParsedDiffLine, lang: string) {
    if (line.kind === "hunk" || line.kind === "meta") {
        return line.content;
    }
    const prefix =
        line.content.startsWith("+") || line.content.startsWith("-") || line.content.startsWith(" ")
            ? line.content[0]
            : "";
    const body = prefix.length > 0 ? line.content.slice(1) : line.content;
    const tokens = tokenizeLine(body, lang);
    return (
        <>
            {prefix.length > 0 ? <span className="diff-prefix">{prefix}</span> : null}
            {tokens.map((tok, idx) =>
                tok.kind === "plain" ? (
                    <Fragment key={idx}>{tok.value}</Fragment>
                ) : (
                    <span key={idx} className={`tok-${tok.kind}`}>
                        {tok.value}
                    </span>
                ),
            )}
        </>
    );
}

export function DiffPanel({
    threadId,
    files,
    comments,
    onAddComment,
    onResolveComment,
    onRefreshDiff,
    vcsBranches,
    compareBaseRef,
    onChangeCompareBaseRef,
    onEditComment,
    onDeleteComment,
}: DiffPanelProps) {
    const [selectedPath, setSelectedPath] = useState<string | undefined>(files[0]?.path);
    const [viewMode, setViewMode] = useState<DiffViewMode>("unified");
    const [wordWrap, setWordWrap] = useState(false);
    const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());
    const [commentTarget, setCommentTarget] = useState<{ index: number; line: number } | undefined>(
        undefined,
    );
    const [commentBody, setCommentBody] = useState("");
    const [editingCommentId, setEditingCommentId] = useState<string | undefined>(undefined);
    const [editingCommentBody, setEditingCommentBody] = useState("");
    const diffLinesRef = useRef<HTMLDivElement | null>(null);
    const copyTimerRef = useRef<number | null>(null);
    const [copiedFile, setCopiedFile] = useState(false);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (files.length === 0) {
            setSelectedPath(undefined);
            return;
        }
        if (selectedPath === undefined || !files.some((f) => f.path === selectedPath)) {
            setSelectedPath(files[0].path);
        }
    }, [files, selectedPath]);

    useEffect(() => {
        setCommentTarget(undefined);
        setCommentBody("");
        setEditingCommentId(undefined);
        setEditingCommentBody("");
    }, [selectedPath, threadId]);

    useEffect(() => {
        setCollapsedFiles(new Set());
    }, [threadId]);

    const compareOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: HEAD_COMPARE_VALUE,
                label: "Working tree (HEAD)",
                description: "Uncommitted local changes",
                icon: <GitBranchIcon size={12} />,
            },
        ];
        const seen = new Set<string>();
        for (const branch of vcsBranches ?? []) {
            if (seen.has(branch.name)) {
                continue;
            }
            seen.add(branch.name);
            opts.push({
                value: branch.name,
                label: branch.name,
                description: branch.current
                    ? "current branch"
                    : branch.remote === true
                      ? "remote"
                      : "local",
                icon: <GitBranchIcon size={12} />,
            });
        }
        if (
            compareBaseRef !== undefined &&
            compareBaseRef.length > 0 &&
            !seen.has(compareBaseRef)
        ) {
            opts.push({
                value: compareBaseRef,
                label: compareBaseRef,
                description: "custom ref",
                icon: <GitBranchIcon size={12} />,
            });
        }
        return opts;
    }, [vcsBranches, compareBaseRef]);

    const showCompareSelector =
        onChangeCompareBaseRef !== undefined ||
        (vcsBranches !== undefined && vcsBranches.length > 0);

    const activeFile = useMemo(
        () => files.find((f) => f.path === selectedPath) ?? files[0],
        [files, selectedPath],
    );

    const activeLang = useMemo(
        () => (activeFile !== undefined ? inferLanguageFromPath(activeFile.path) : ""),
        [activeFile],
    );

    const parsedLines = useMemo(
        () => (activeFile !== undefined ? parseUnifiedPatch(activeFile.patch) : []),
        [activeFile],
    );

    const splitRows = useMemo(
        () => (viewMode === "split" ? buildSplitDiffRows(parsedLines) : []),
        [viewMode, parsedLines],
    );

    const activeFileComments = useMemo(() => {
        if (activeFile === undefined) {
            return [];
        }
        return comments.filter((comment) => comment.filePath === activeFile.path);
    }, [comments, activeFile]);

    const { commentsByLineIndex, unmatchedComments } = useMemo(() => {
        const byIndex = new Map<number, DiffCommentRecord[]>();
        const newLineToIndex = new Map<number, number>();
        const delLineToIndex = new Map<number, number>();

        parsedLines.forEach((line, index) => {
            if ((line.kind === "add" || line.kind === "context") && line.newLine !== undefined) {
                if (!newLineToIndex.has(line.newLine)) {
                    newLineToIndex.set(line.newLine, index);
                }
            } else if (line.kind === "del" && line.oldLine !== undefined) {
                if (!delLineToIndex.has(line.oldLine)) {
                    delLineToIndex.set(line.oldLine, index);
                }
            }
        });

        const unmatched: DiffCommentRecord[] = [];
        for (const comment of activeFileComments) {
            const targetIdx = newLineToIndex.get(comment.line) ?? delLineToIndex.get(comment.line);
            if (targetIdx === undefined) {
                unmatched.push(comment);
            } else {
                const list = byIndex.get(targetIdx) ?? [];
                list.push(comment);
                byIndex.set(targetIdx, list);
            }
        }
        return { commentsByLineIndex: byIndex, unmatchedComments: unmatched };
    }, [parsedLines, activeFileComments]);

    if (threadId === undefined) {
        return (
            <div className="empty-panel-state">
                <FileDiffIcon size={16} />
                <span>Select a session to review file changes.</span>
            </div>
        );
    }

    const renderCompareMenu = () =>
        showCompareSelector ? (
            <PopoverMenu
                className="diff-compare-menu"
                ariaLabel="Compare diff against branch"
                value={
                    compareBaseRef !== undefined && compareBaseRef.length > 0
                        ? compareBaseRef
                        : HEAD_COMPARE_VALUE
                }
                options={compareOptions}
                disabled={onChangeCompareBaseRef === undefined}
                size="sm"
                searchable={compareOptions.length > 6}
                searchPlaceholder="Filter branches..."
                onChange={(next) => {
                    onChangeCompareBaseRef?.(next === HEAD_COMPARE_VALUE ? undefined : next);
                }}
            />
        ) : null;

    if (files.length === 0) {
        return (
            <div className="empty-panel-state">
                <FileDiffIcon size={16} />
                <span>
                    {compareBaseRef !== undefined && compareBaseRef.length > 0
                        ? `No differences against ${compareBaseRef}.`
                        : "No file changes yet."}
                </span>
                {renderCompareMenu()}
                {onRefreshDiff !== undefined ? (
                    <Button variant="secondary" size="xs" onClick={() => onRefreshDiff(threadId)}>
                        <RefreshIcon size={12} />
                        <span>Refresh Diff</span>
                    </Button>
                ) : null}
            </div>
        );
    }

    const allCollapsed = files.length > 0 && files.every((file) => collapsedFiles.has(file.path));
    const isActiveCollapsed = activeFile !== undefined && collapsedFiles.has(activeFile.path);

    const handleToggleCollapseAll = (): void => {
        if (allCollapsed) {
            setCollapsedFiles(new Set());
        } else {
            setCollapsedFiles(new Set(files.map((file) => file.path)));
        }
    };

    const handleToggleFileCollapsed = (filePath: string): void => {
        setCollapsedFiles((prev) => {
            const next = new Set(prev);
            if (next.has(filePath)) {
                next.delete(filePath);
            } else {
                next.add(filePath);
            }
            return next;
        });
    };

    const handleSubmitComment = (sendToAgent: boolean): void => {
        const trimmed = commentBody.trim();
        if (activeFile === undefined || commentTarget === undefined || trimmed.length === 0) {
            return;
        }
        onAddComment(threadId, activeFile.path, commentTarget.line, trimmed, sendToAgent);
        setCommentBody("");
        setCommentTarget(undefined);
        if (diffLinesRef.current !== null) {
            diffLinesRef.current.scrollLeft = 0;
        }
    };

    const handleCommentKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setCommentTarget(undefined);
            setCommentBody("");
            return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            handleSubmitComment(true);
        }
    };

    const handleSaveEditedComment = (commentId: string): void => {
        const trimmed = editingCommentBody.trim();
        if (trimmed.length === 0 || onEditComment === undefined) {
            return;
        }
        onEditComment(threadId, commentId, trimmed);
        setEditingCommentId(undefined);
        setEditingCommentBody("");
    };

    const handleEditKeyDown = (
        event: KeyboardEvent<HTMLTextAreaElement>,
        commentId: string,
    ): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setEditingCommentId(undefined);
            setEditingCommentBody("");
            return;
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            handleSaveEditedComment(commentId);
        }
    };

    const handleCopyPath = (): void => {
        if (activeFile === undefined) {
            return;
        }
        if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
            void navigator.clipboard.writeText(activeFile.path).then(
                () => {
                    setCopiedFile(true);
                    if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current);
                    }
                    copyTimerRef.current = window.setTimeout(() => {
                        setCopiedFile(false);
                        copyTimerRef.current = null;
                    }, 1400);
                },
                () => undefined,
            );
        }
    };

    const renderCommentCard = (comment: DiffCommentRecord) => {
        const isEditing = editingCommentId === comment.id;
        return (
            <div
                key={comment.id}
                className={`diff-comment-thread${comment.resolved ? " diff-comment-thread--resolved" : ""}`}
            >
                <div className="diff-comment-meta">
                    <div className="diff-comment-meta-left">
                        <MessageSquareIcon size={11} />
                        <span className="mono tabular-nums">L{comment.line}</span>
                        <Badge variant={comment.resolved ? "emerald" : "blue"} size="xs">
                            {comment.resolved ? "resolved" : "review note"}
                        </Badge>
                    </div>
                    <div className="diff-comment-actions">
                        {onEditComment !== undefined && !isEditing ? (
                            <button
                                type="button"
                                className="diff-comment-icon-btn"
                                aria-label="Edit comment"
                                title="Edit comment"
                                onClick={() => {
                                    setEditingCommentId(comment.id);
                                    setEditingCommentBody(comment.body);
                                }}
                            >
                                <PencilIcon size={11} />
                            </button>
                        ) : null}
                        {onDeleteComment !== undefined ? (
                            <button
                                type="button"
                                className="diff-comment-icon-btn diff-comment-icon-btn--danger"
                                aria-label="Delete comment"
                                title="Delete comment"
                                onClick={() => onDeleteComment(threadId, comment.id)}
                            >
                                <TrashIcon size={11} />
                            </button>
                        ) : null}
                        {onResolveComment !== undefined ? (
                            <button
                                type="button"
                                className="diff-resolve-btn"
                                aria-pressed={comment.resolved}
                                onClick={() =>
                                    onResolveComment(threadId, comment.id, !comment.resolved)
                                }
                            >
                                <CheckIcon size={11} />
                                <span>{comment.resolved ? "Reopen" : "Resolve"}</span>
                            </button>
                        ) : null}
                    </div>
                </div>
                {isEditing ? (
                    <div className="diff-comment-edit-box">
                        <Textarea
                            rows={2}
                            autoFocus
                            aria-label="Edit diff review comment"
                            value={editingCommentBody}
                            onChange={(event) => setEditingCommentBody(event.target.value)}
                            onKeyDown={(event) => handleEditKeyDown(event, comment.id)}
                        />
                        <div className="diff-comment-edit-actions">
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                    setEditingCommentId(undefined);
                                    setEditingCommentBody("");
                                }}
                            >
                                Cancel
                            </Button>
                            <Button
                                variant="primary"
                                size="xs"
                                disabled={editingCommentBody.trim().length === 0}
                                onClick={() => handleSaveEditedComment(comment.id)}
                            >
                                Update
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="diff-comment-text">{comment.body}</div>
                )}
            </div>
        );
    };

    const renderCommentBox = (targetLine: number) => (
        <div className="diff-comment-box" data-testid="diff-comment-box">
            <div className="diff-comment-box-label">
                Review comment on{" "}
                <code className="mono">
                    {activeFile?.path}:{targetLine}
                </code>
            </div>
            <Textarea
                rows={3}
                autoFocus
                aria-label="Diff review comment"
                placeholder="Write review feedback... (⌘Enter to send, Esc to cancel)"
                value={commentBody}
                onChange={(event) => setCommentBody(event.target.value)}
                onKeyDown={handleCommentKeyDown}
            />
            <div className="diff-comment-box-actions">
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                        setCommentTarget(undefined);
                        setCommentBody("");
                    }}
                >
                    Cancel
                </Button>
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={commentBody.trim().length === 0}
                    onClick={() => handleSubmitComment(false)}
                >
                    Save
                </Button>
                <Button
                    variant="primary"
                    size="xs"
                    disabled={commentBody.trim().length === 0}
                    onClick={() => handleSubmitComment(true)}
                >
                    <SendIcon size={11} />
                    <span>Send to Agent</span>
                </Button>
            </div>
        </div>
    );

    const wrapClass = wordWrap ? " diff-lines--wrap" : "";

    return (
        <div className="diff-panel" data-testid="diff-panel">
            <div className="diff-toolbar diff-toolbar--extended">
                <div className="diff-toolbar-left">
                    <div className="segmented-control" role="group" aria-label="Diff view mode">
                        <button
                            type="button"
                            className={`segmented-btn${viewMode === "unified" ? " segmented-btn--active" : ""}`}
                            onClick={() => setViewMode("unified")}
                        >
                            Unified
                        </button>
                        <button
                            type="button"
                            className={`segmented-btn${viewMode === "split" ? " segmented-btn--active" : ""}`}
                            onClick={() => setViewMode("split")}
                        >
                            Split
                        </button>
                    </div>

                    {renderCompareMenu()}
                </div>

                <div className="diff-toolbar-right">
                    <button
                        type="button"
                        className={`diff-toggle-btn${wordWrap ? " diff-toggle-btn--active" : ""}`}
                        aria-pressed={wordWrap}
                        aria-label="Toggle word wrap"
                        title="Toggle word wrap"
                        onClick={() => setWordWrap((prev) => !prev)}
                    >
                        <span>Wrap</span>
                    </button>

                    <button
                        type="button"
                        className="diff-toggle-btn"
                        aria-label={allCollapsed ? "Expand all files" : "Collapse all files"}
                        title={allCollapsed ? "Expand all files" : "Collapse all files"}
                        onClick={handleToggleCollapseAll}
                    >
                        <span>{allCollapsed ? "Expand All" : "Collapse All"}</span>
                    </button>

                    {onRefreshDiff !== undefined ? (
                        <Button
                            variant="ghost"
                            size="xs"
                            aria-label="Refresh diff"
                            title="Refresh diff"
                            onClick={() => onRefreshDiff(threadId)}
                        >
                            <RefreshIcon size={12} />
                            <span>Refresh</span>
                        </Button>
                    ) : null}
                </div>
            </div>

            <div className="diff-file-list" aria-label="Changed files">
                {files.map((file) => {
                    const badge = statusBadge(file.status);
                    const active = file.path === activeFile?.path;
                    const fileComments = comments.filter((c) => c.filePath === file.path).length;
                    const isFileCollapsed = collapsedFiles.has(file.path);
                    return (
                        <button
                            key={file.path}
                            type="button"
                            className={`diff-file-btn${active ? " diff-file-btn--active" : ""}`}
                            onClick={() => {
                                if (active && isFileCollapsed) {
                                    handleToggleFileCollapsed(file.path);
                                }
                                setSelectedPath(file.path);
                            }}
                        >
                            <div className="diff-file-btn-left">
                                <Badge variant={badge.variant} size="xs" mono>
                                    {badge.letter}
                                </Badge>
                                <span className="diff-file-path" dir="ltr">
                                    {file.path}
                                </span>
                            </div>
                            <div className="diff-stats tabular-nums">
                                {fileComments > 0 ? (
                                    <Badge variant="blue" size="xs" mono>
                                        {fileComments}
                                    </Badge>
                                ) : null}
                                <span className="diff-add-stat">+{file.additions}</span>
                                <span className="diff-del-stat">-{file.deletions}</span>
                            </div>
                        </button>
                    );
                })}
            </div>

            {activeFile !== undefined ? (
                <div className="diff-viewer">
                    <div className="diff-viewer-header" dir="ltr">
                        <div className="diff-viewer-header-left">
                            <button
                                type="button"
                                className="diff-collapse-btn"
                                aria-expanded={!isActiveCollapsed}
                                aria-label={
                                    isActiveCollapsed
                                        ? `Expand ${activeFile.path}`
                                        : `Collapse ${activeFile.path}`
                                }
                                onClick={() => handleToggleFileCollapsed(activeFile.path)}
                            >
                                {isActiveCollapsed ? (
                                    <ChevronRightIcon size={12} />
                                ) : (
                                    <ChevronDownIcon size={12} />
                                )}
                            </button>
                            <span className="diff-viewer-filename" title={activeFile.path}>
                                {activeFile.path}
                            </span>
                        </div>
                        <div className="diff-viewer-header-right">
                            <Button
                                variant="ghost"
                                size="icon"
                                className="diff-copy-btn"
                                aria-label="Copy file path"
                                title={copiedFile ? "Copied path" : "Copy file path"}
                                onClick={handleCopyPath}
                            >
                                {copiedFile ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                            </Button>
                        </div>
                    </div>

                    {isActiveCollapsed ? (
                        <button
                            type="button"
                            className="diff-collapsed-notice"
                            onClick={() => handleToggleFileCollapsed(activeFile.path)}
                        >
                            Diff collapsed (+{activeFile.additions} -{activeFile.deletions}) · Click
                            to expand
                        </button>
                    ) : parsedLines.length === 0 ? (
                        <div className="diff-empty-patch">
                            Patch preview unavailable (
                            {`+${activeFile.additions} -${activeFile.deletions}`}).
                        </div>
                    ) : viewMode === "split" ? (
                        <div
                            ref={diffLinesRef}
                            className={`diff-lines diff-lines--split${wrapClass}`}
                            dir="ltr"
                            data-testid="diff-split-view"
                        >
                            <div className="diff-split-inner">
                                {splitRows.map((row, rowIdx) => {
                                    if (row.kind === "hunk" || row.kind === "meta") {
                                        return (
                                            <div
                                                key={`split-hunk-${rowIdx}`}
                                                className={`diff-split-hunk${row.kind === "meta" ? " diff-split-meta" : ""}`}
                                            >
                                                {row.hunkLine?.content ?? ""}
                                            </div>
                                        );
                                    }
                                    const leftCell = row.left;
                                    const rightCell = row.right;
                                    const rowComments: DiffCommentRecord[] = [];
                                    if (leftCell !== undefined) {
                                        rowComments.push(
                                            ...(commentsByLineIndex.get(leftCell.index) ?? []),
                                        );
                                    }
                                    if (
                                        rightCell !== undefined &&
                                        rightCell.index !== leftCell?.index
                                    ) {
                                        rowComments.push(
                                            ...(commentsByLineIndex.get(rightCell.index) ?? []),
                                        );
                                    }
                                    const activeCommentCell =
                                        commentTarget !== undefined &&
                                        (commentTarget.index === leftCell?.index ||
                                            commentTarget.index === rightCell?.index)
                                            ? commentTarget
                                            : undefined;

                                    return (
                                        <Fragment key={`split-row-${rowIdx}`}>
                                            <div className="diff-split-row">
                                                <button
                                                    type="button"
                                                    disabled={
                                                        leftCell === undefined ||
                                                        leftCell.line.commentLine === undefined
                                                    }
                                                    className={`diff-split-cell${
                                                        leftCell === undefined
                                                            ? " diff-split-cell--empty"
                                                            : leftCell.line.kind === "del"
                                                              ? " diff-line--del"
                                                              : ""
                                                    }`}
                                                    onClick={() => {
                                                        if (
                                                            leftCell !== undefined &&
                                                            leftCell.line.commentLine !== undefined
                                                        ) {
                                                            const targetLine =
                                                                leftCell.line.commentLine;
                                                            setCommentTarget((prev) =>
                                                                prev?.index === leftCell.index
                                                                    ? undefined
                                                                    : {
                                                                          index: leftCell.index,
                                                                          line: targetLine,
                                                                      },
                                                            );
                                                            setCommentBody("");
                                                        }
                                                    }}
                                                >
                                                    <span className="diff-line-num tabular-nums">
                                                        {leftCell?.line.oldLine ?? ""}
                                                    </span>
                                                    <span className="diff-line-code">
                                                        {leftCell !== undefined
                                                            ? renderDiffCode(
                                                                  leftCell.line,
                                                                  activeLang,
                                                              )
                                                            : ""}
                                                    </span>
                                                </button>

                                                <button
                                                    type="button"
                                                    disabled={
                                                        rightCell === undefined ||
                                                        rightCell.line.commentLine === undefined
                                                    }
                                                    className={`diff-split-cell${
                                                        rightCell === undefined
                                                            ? " diff-split-cell--empty"
                                                            : rightCell.line.kind === "add"
                                                              ? " diff-line--add"
                                                              : ""
                                                    }`}
                                                    onClick={() => {
                                                        if (
                                                            rightCell !== undefined &&
                                                            rightCell.line.commentLine !== undefined
                                                        ) {
                                                            const targetLine =
                                                                rightCell.line.commentLine;
                                                            setCommentTarget((prev) =>
                                                                prev?.index === rightCell.index
                                                                    ? undefined
                                                                    : {
                                                                          index: rightCell.index,
                                                                          line: targetLine,
                                                                      },
                                                            );
                                                            setCommentBody("");
                                                        }
                                                    }}
                                                >
                                                    <span className="diff-line-num tabular-nums">
                                                        {rightCell?.line.newLine ?? ""}
                                                    </span>
                                                    <span className="diff-line-code">
                                                        {rightCell !== undefined
                                                            ? renderDiffCode(
                                                                  rightCell.line,
                                                                  activeLang,
                                                              )
                                                            : ""}
                                                    </span>
                                                </button>
                                            </div>
                                            {rowComments.map(renderCommentCard)}
                                            {activeCommentCell !== undefined
                                                ? renderCommentBox(activeCommentCell.line)
                                                : null}
                                        </Fragment>
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <div ref={diffLinesRef} className={`diff-lines${wrapClass}`} dir="ltr">
                            <div className="diff-lines-inner">
                                {parsedLines.map((line, index) => {
                                    const isNonInteractive =
                                        line.kind === "hunk" || line.kind === "meta";
                                    const targetLine = line.commentLine;
                                    const isCommenting =
                                        !isNonInteractive &&
                                        targetLine !== undefined &&
                                        commentTarget?.index === index;
                                    const existingComments = commentsByLineIndex.get(index) ?? [];

                                    const lineClass =
                                        line.kind === "add"
                                            ? "diff-line diff-line--add"
                                            : line.kind === "del"
                                              ? "diff-line diff-line--del"
                                              : line.kind === "hunk"
                                                ? "diff-line diff-line--hunk"
                                                : line.kind === "meta"
                                                  ? "diff-line diff-line--meta"
                                                  : "diff-line";

                                    const ariaLabel =
                                        isNonInteractive || targetLine === undefined
                                            ? line.kind === "meta"
                                                ? "Diff metadata"
                                                : "Diff hunk header"
                                            : line.kind === "add"
                                              ? `Comment on added line ${targetLine}`
                                              : line.kind === "del"
                                                ? `Comment on deleted line ${targetLine}`
                                                : `Comment on line ${targetLine}`;

                                    return (
                                        <Fragment key={`${activeFile.path}-${index}`}>
                                            <button
                                                type="button"
                                                className={lineClass}
                                                disabled={isNonInteractive}
                                                aria-label={ariaLabel}
                                                onClick={() => {
                                                    if (
                                                        !isNonInteractive &&
                                                        targetLine !== undefined
                                                    ) {
                                                        setCommentTarget((prev) =>
                                                            prev?.index === index
                                                                ? undefined
                                                                : { index, line: targetLine },
                                                        );
                                                        setCommentBody("");
                                                    }
                                                }}
                                            >
                                                <span className="diff-line-num tabular-nums">
                                                    {line.oldLine ?? ""}
                                                </span>
                                                <span className="diff-line-num tabular-nums">
                                                    {line.newLine ?? ""}
                                                </span>
                                                <span className="diff-line-add-btn">
                                                    {isNonInteractive ? "" : "+"}
                                                </span>
                                                <span className="diff-line-code">
                                                    {renderDiffCode(line, activeLang)}
                                                </span>
                                            </button>

                                            {existingComments.map(renderCommentCard)}
                                            {isCommenting && targetLine !== undefined
                                                ? renderCommentBox(targetLine)
                                                : null}
                                        </Fragment>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {!isActiveCollapsed && unmatchedComments.length > 0 ? (
                        <div className="diff-unmatched-footer">
                            <div className="diff-unmatched-title">
                                Additional comments ({unmatchedComments.length})
                            </div>
                            {unmatchedComments.map(renderCommentCard)}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
