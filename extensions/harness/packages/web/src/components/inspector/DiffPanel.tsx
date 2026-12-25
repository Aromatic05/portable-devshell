import type { DiffCommentRecord, DiffFileRecord } from "@portable-devshell/harness-contracts";
import { Fragment, useEffect, useMemo, useState } from "react";
import { parseUnifiedPatch } from "../../lib/format.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { FileDiffIcon, MessageSquareIcon, SendIcon } from "../ui/Icons.js";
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

    const commentsByLine = useMemo(() => {
        const map = new Map<number, DiffCommentRecord[]>();
        if (activeFile === undefined) {
            return map;
        }
        for (const comment of comments) {
            if (comment.filePath !== activeFile.path) {
                continue;
            }
            const list = map.get(comment.line) ?? [];
            list.push(comment);
            map.set(comment.line, list);
        }
        return map;
    }, [comments, activeFile]);

    if (threadId === undefined) {
        return (
            <div className="empty-panel-state">
                <FileDiffIcon size={18} />
                <span>Select a thread to inspect workspace diffs.</span>
            </div>
        );
    }

    if (files.length === 0) {
        return (
            <div className="empty-panel-state">
                <FileDiffIcon size={18} />
                <span>No file changes recorded for this thread yet.</span>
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
    };

    return (
        <>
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
                            <div
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 6,
                                    minWidth: 0,
                                }}
                            >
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
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                            {activeFile.path}
                        </span>
                        <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                            Click any line to comment
                        </span>
                    </div>

                    <div className="diff-lines" dir="ltr">
                        {parsedLines.map((line, index) => {
                            const targetLine = line.commentLine;
                            const isCommenting =
                                targetLine !== undefined &&
                                line.kind !== "hunk" &&
                                commentTarget?.index === index;
                            const existingComments =
                                targetLine !== undefined &&
                                (line.kind === "add" || line.kind === "context")
                                    ? (commentsByLine.get(targetLine) ?? [])
                                    : [];

                            const lineClass =
                                line.kind === "add"
                                    ? "diff-line diff-line--add"
                                    : line.kind === "del"
                                      ? "diff-line diff-line--del"
                                      : line.kind === "hunk"
                                        ? "diff-line diff-line--hunk"
                                        : "diff-line";

                            const ariaLabel =
                                line.kind === "hunk" || targetLine === undefined
                                    ? "Diff hunk header"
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
                                        disabled={line.kind === "hunk"}
                                        aria-label={ariaLabel}
                                        onClick={() => {
                                            if (targetLine !== undefined) {
                                                setCommentTarget((prev) =>
                                                    prev?.index === index
                                                        ? undefined
                                                        : { index, line: targetLine },
                                                );
                                                setCommentBody("");
                                            }
                                        }}
                                    >
                                        <span className="diff-line-num">{line.oldLine ?? ""}</span>
                                        <span className="diff-line-num">{line.newLine ?? ""}</span>
                                        <span className="diff-line-add-btn">
                                            {line.kind === "hunk" ? "" : "+"}
                                        </span>
                                        <span className="diff-line-code">{line.content}</span>
                                    </button>

                                    {existingComments.map((comment) => (
                                        <div key={comment.id} className="diff-comment-thread">
                                            <div
                                                style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    gap: 6,
                                                    fontSize: 11,
                                                    color: "var(--text-muted)",
                                                }}
                                            >
                                                <MessageSquareIcon size={11} />
                                                <span className="mono">L{comment.line}</span>
                                                <Badge
                                                    variant={comment.resolved ? "emerald" : "blue"}
                                                    size="xs"
                                                >
                                                    {comment.resolved ? "resolved" : "review note"}
                                                </Badge>
                                            </div>
                                            <div style={{ fontSize: 12.5 }}>{comment.body}</div>
                                        </div>
                                    ))}

                                    {isCommenting ? (
                                        <div
                                            className="diff-comment-box"
                                            data-testid="diff-comment-box"
                                        >
                                            <div
                                                style={{
                                                    fontSize: 11.5,
                                                    color: "var(--text-secondary)",
                                                }}
                                            >
                                                Inline review on{" "}
                                                <code className="mono">
                                                    {activeFile.path}:{targetLine}
                                                </code>
                                            </div>
                                            <Textarea
                                                rows={3}
                                                aria-label="Diff review comment"
                                                placeholder="Write review feedback for this line..."
                                                value={commentBody}
                                                onChange={(event) =>
                                                    setCommentBody(event.target.value)
                                                }
                                            />
                                            <div
                                                style={{
                                                    display: "flex",
                                                    justifyContent: "flex-end",
                                                    gap: 6,
                                                    flexWrap: "wrap",
                                                }}
                                            >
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
                                                    Save Comment
                                                </Button>
                                                <Button
                                                    variant="primary"
                                                    size="xs"
                                                    disabled={commentBody.trim().length === 0}
                                                    onClick={() => handleSubmitComment(true)}
                                                >
                                                    <SendIcon size={11} />
                                                    <span>Comment &amp; Send to Agent</span>
                                                </Button>
                                            </div>
                                        </div>
                                    ) : null}
                                </Fragment>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </>
    );
}
