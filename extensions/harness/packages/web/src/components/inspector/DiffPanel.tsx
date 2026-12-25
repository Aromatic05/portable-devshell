import type { DiffCommentRecord, DiffFileRecord } from "@portable-devshell/harness-contracts";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { parseUnifiedPatch } from "../../lib/format.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { CheckIcon, CopyIcon, FileDiffIcon, MessageSquareIcon, SendIcon } from "../ui/Icons.js";
import { Textarea } from "../ui/Input.js";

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
}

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

export function DiffPanel({ threadId, files, comments, onAddComment }: DiffPanelProps) {
    const [selectedPath, setSelectedPath] = useState<string | undefined>(files[0]?.path);
    const [commentTarget, setCommentTarget] = useState<{ index: number; line: number } | undefined>(
        undefined,
    );
    const [commentBody, setCommentBody] = useState("");
    const diffLinesRef = useRef<HTMLDivElement | null>(null);
    const [copiedFile, setCopiedFile] = useState(false);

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
    }, [selectedPath, threadId]);

    const activeFile = useMemo(
        () => files.find((f) => f.path === selectedPath) ?? files[0],
        [files, selectedPath],
    );

    const parsedLines = useMemo(
        () => (activeFile !== undefined ? parseUnifiedPatch(activeFile.patch) : []),
        [activeFile],
    );

    const activeFileComments = useMemo(() => {
        if (activeFile === undefined) {
            return [];
        }
        return comments.filter((comment) => comment.filePath === activeFile.path);
    }, [comments, activeFile]);

    // Assign each comment to a single line index (preferring add/context newLine, falling back to del oldLine)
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

    if (files.length === 0) {
        return (
            <div className="empty-panel-state">
                <FileDiffIcon size={16} />
                <span>No file changes yet.</span>
            </div>
        );
    }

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

    const handleCopyPath = (): void => {
        if (activeFile === undefined) {
            return;
        }
        if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
            void navigator.clipboard.writeText(activeFile.path).then(
                () => {
                    setCopiedFile(true);
                    setTimeout(() => setCopiedFile(false), 1400);
                },
                () => undefined,
            );
        }
    };

    return (
        <div className="diff-panel">
            <div className="diff-file-list" aria-label="Changed files">
                {files.map((file) => {
                    const badge = statusBadge(file.status);
                    const active = file.path === activeFile?.path;
                    const fileComments = comments.filter((c) => c.filePath === file.path).length;
                    return (
                        <button
                            key={file.path}
                            type="button"
                            className={`diff-file-btn${active ? " diff-file-btn--active" : ""}`}
                            onClick={() => setSelectedPath(file.path)}
                        >
                            <div className="diff-file-btn-left">
                                <Badge variant={badge.variant} size="xs" mono>
                                    {badge.letter}
                                </Badge>
                                <span className="diff-file-path" dir="ltr">
                                    {file.path}
                                </span>
                            </div>
                            <div className="diff-stats">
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
                        <span className="diff-viewer-filename" title={activeFile.path}>
                            {activeFile.path}
                        </span>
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

                    {parsedLines.length === 0 ? (
                        <div className="diff-empty-patch">
                            Patch preview unavailable (
                            {`+${activeFile.additions} -${activeFile.deletions}`}).
                        </div>
                    ) : (
                        <div ref={diffLinesRef} className="diff-lines" dir="ltr">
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
                                                <span className="diff-line-num">
                                                    {line.oldLine ?? ""}
                                                </span>
                                                <span className="diff-line-num">
                                                    {line.newLine ?? ""}
                                                </span>
                                                <span className="diff-line-add-btn">
                                                    {isNonInteractive ? "" : "+"}
                                                </span>
                                                <span className="diff-line-code">
                                                    {line.content}
                                                </span>
                                            </button>

                                            {existingComments.map((comment) => (
                                                <div
                                                    key={comment.id}
                                                    className="diff-comment-thread"
                                                >
                                                    <div className="diff-comment-meta">
                                                        <MessageSquareIcon size={11} />
                                                        <span className="mono">
                                                            L{comment.line}
                                                        </span>
                                                        <Badge
                                                            variant={
                                                                comment.resolved
                                                                    ? "emerald"
                                                                    : "blue"
                                                            }
                                                            size="xs"
                                                        >
                                                            {comment.resolved
                                                                ? "resolved"
                                                                : "review note"}
                                                        </Badge>
                                                    </div>
                                                    <div className="diff-comment-text">
                                                        {comment.body}
                                                    </div>
                                                </div>
                                            ))}

                                            {isCommenting ? (
                                                <div
                                                    className="diff-comment-box"
                                                    data-testid="diff-comment-box"
                                                >
                                                    <div className="diff-comment-box-label">
                                                        Review comment on{" "}
                                                        <code className="mono">
                                                            {activeFile.path}:{targetLine}
                                                        </code>
                                                    </div>
                                                    <Textarea
                                                        rows={3}
                                                        autoFocus
                                                        aria-label="Diff review comment"
                                                        placeholder="Write review feedback... (⌘Enter to send, Esc to cancel)"
                                                        value={commentBody}
                                                        onChange={(event) =>
                                                            setCommentBody(event.target.value)
                                                        }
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
                                                            disabled={
                                                                commentBody.trim().length === 0
                                                            }
                                                            onClick={() =>
                                                                handleSubmitComment(false)
                                                            }
                                                        >
                                                            Save
                                                        </Button>
                                                        <Button
                                                            variant="primary"
                                                            size="xs"
                                                            disabled={
                                                                commentBody.trim().length === 0
                                                            }
                                                            onClick={() =>
                                                                handleSubmitComment(true)
                                                            }
                                                        >
                                                            <SendIcon size={11} />
                                                            <span>Send to Agent</span>
                                                        </Button>
                                                    </div>
                                                </div>
                                            ) : null}
                                        </Fragment>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {unmatchedComments.length > 0 ? (
                        <div className="diff-unmatched-footer">
                            <div className="diff-unmatched-title">
                                Additional comments ({unmatchedComments.length})
                            </div>
                            {unmatchedComments.map((comment) => (
                                <div key={comment.id} className="diff-comment-thread">
                                    <div className="diff-comment-meta">
                                        <MessageSquareIcon size={11} />
                                        <span className="mono">L{comment.line}</span>
                                        <Badge
                                            variant={comment.resolved ? "emerald" : "blue"}
                                            size="xs"
                                        >
                                            {comment.resolved ? "resolved" : "review note"}
                                        </Badge>
                                    </div>
                                    <div className="diff-comment-text">{comment.body}</div>
                                </div>
                            ))}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
