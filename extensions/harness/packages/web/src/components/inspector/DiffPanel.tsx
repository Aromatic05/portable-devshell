import type {
    DiffCommentRecord,
    DiffFileRecord,
    GlobalSettings,
    VcsBranchInfo,
    VcsMutationResult,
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
    SparklesIcon,
    TrashIcon,
    XIcon,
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
    globalSettings?: GlobalSettings;
    diffIgnoreWhitespace?: boolean;
    onToggleDiffIgnoreWhitespace?: (ignore: boolean) => void;
    onSendReviewToAgent?: (threadId: string, reviewPrompt: string) => void;
    onStageChanges?: (threadId: string, paths?: readonly string[]) => Promise<VcsMutationResult>;
    onUnstageChanges?: (threadId: string, paths?: readonly string[]) => Promise<VcsMutationResult>;
    onDiscardChanges?: (threadId: string, paths: readonly string[]) => Promise<VcsMutationResult>;
    onCommitChanges?: (
        threadId: string,
        message: string,
        stageAll?: boolean,
    ) => Promise<VcsMutationResult>;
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

function buildCommitDraft(files: readonly DiffFileRecord[]): string {
    const count = files.length;
    if (count === 0) {
        return "";
    }
    const baseNames = files.slice(0, 3).map((file) => {
        const parts = file.path.split("/");
        return parts[parts.length - 1] || file.path;
    });
    const suffix = count > 3 ? `, +${count - 3} more` : "";
    const allAdded = files.every((file) => file.status === "added");
    const allDeleted = files.every((file) => file.status === "deleted");
    const verb = allAdded ? "add" : allDeleted ? "remove" : "update";
    const unit = count === 1 ? "file" : "files";
    return `chore: ${verb} ${count} ${unit} (${baseNames.join(", ")}${suffix})`;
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
    globalSettings,
    diffIgnoreWhitespace,
    onToggleDiffIgnoreWhitespace,
    onSendReviewToAgent,
    onStageChanges,
    onUnstageChanges,
    onDiscardChanges,
    onCommitChanges,
}: DiffPanelProps) {
    const [selectedPath, setSelectedPath] = useState<string | undefined>(files[0]?.path);
    const [viewMode, setViewMode] = useState<DiffViewMode>(() =>
        globalSettings?.diffLayout === "split" ? "split" : "unified",
    );
    const [wordWrap, setWordWrap] = useState<boolean>(() => globalSettings?.wordWrap ?? true);
    const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());
    const [commentTarget, setCommentTarget] = useState<{ index: number; line: number } | undefined>(
        undefined,
    );
    const [commentBody, setCommentBody] = useState("");
    const [editingCommentId, setEditingCommentId] = useState<string | undefined>(undefined);
    const [editingCommentBody, setEditingCommentBody] = useState("");
    const [commitMessage, setCommitMessage] = useState("");
    const [vcsBusyAction, setVcsBusyAction] = useState<string | undefined>(undefined);
    const [vcsFeedback, setVcsFeedback] = useState<
        { kind: "success" | "error"; text: string } | undefined
    >(undefined);
    const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | undefined>(undefined);
    const diffLinesRef = useRef<HTMLDivElement | null>(null);
    const commitInputRef = useRef<HTMLInputElement | null>(null);
    const copyTimerRef = useRef<number | null>(null);
    const feedbackTimerRef = useRef<number | null>(null);
    const mountedRef = useRef(true);
    const [copiedFile, setCopiedFile] = useState(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
            if (feedbackTimerRef.current !== null) {
                window.clearTimeout(feedbackTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (globalSettings?.diffLayout !== undefined) {
            setViewMode(globalSettings.diffLayout === "split" ? "split" : "unified");
        }
    }, [globalSettings?.diffLayout]);

    useEffect(() => {
        if (globalSettings?.wordWrap !== undefined) {
            setWordWrap(globalSettings.wordWrap);
        }
    }, [globalSettings?.wordWrap]);

    useEffect(() => {
        if (files.length === 0) {
            setSelectedPath(undefined);
            setConfirmDiscardPath(undefined);
            return;
        }
        if (selectedPath === undefined || !files.some((f) => f.path === selectedPath)) {
            setSelectedPath(files[0].path);
        }
        if (confirmDiscardPath !== undefined && !files.some((f) => f.path === confirmDiscardPath)) {
            setConfirmDiscardPath(undefined);
        }
    }, [files, selectedPath, confirmDiscardPath]);

    useEffect(() => {
        setCommentTarget(undefined);
        setCommentBody("");
        setEditingCommentId(undefined);
        setEditingCommentBody("");
    }, [selectedPath, threadId]);

    useEffect(() => {
        setCollapsedFiles(new Set());
        setCommitMessage("");
        setVcsFeedback(undefined);
        setConfirmDiscardPath(undefined);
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

    const unresolvedComments = useMemo(
        () => comments.filter((comment) => !comment.resolved),
        [comments],
    );

    const stagedCount = useMemo(() => files.filter((file) => file.staged === true).length, [files]);

    const activeIgnoreWs = diffIgnoreWhitespace ?? globalSettings?.diffIgnoreWhitespace ?? true;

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

    const renderVcsFeedback = () =>
        vcsFeedback !== undefined ? (
            <div
                className={`diff-vcs-feedback diff-vcs-feedback--${vcsFeedback.kind}`}
                role={vcsFeedback.kind === "error" ? "alert" : "status"}
                data-testid="diff-vcs-feedback"
            >
                <span className="diff-vcs-feedback-text">{vcsFeedback.text}</span>
                <button
                    type="button"
                    className="diff-vcs-feedback-close"
                    aria-label="Dismiss message"
                    onClick={() => setVcsFeedback(undefined)}
                >
                    <XIcon size={11} />
                </button>
            </div>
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
                {renderVcsFeedback()}
                <div className="diff-empty-actions">
                    {renderCompareMenu()}
                    {onToggleDiffIgnoreWhitespace !== undefined ? (
                        <button
                            type="button"
                            className={`diff-toggle-btn${activeIgnoreWs ? " diff-toggle-btn--active" : ""}`}
                            aria-pressed={activeIgnoreWs}
                            title={
                                activeIgnoreWs
                                    ? "Ignoring whitespace changes (click to include)"
                                    : "Showing whitespace changes (click to ignore)"
                            }
                            onClick={() => onToggleDiffIgnoreWhitespace(!activeIgnoreWs)}
                        >
                            <span>Ignore WS</span>
                        </button>
                    ) : null}
                    {onRefreshDiff !== undefined ? (
                        <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => onRefreshDiff(threadId)}
                        >
                            <RefreshIcon size={12} />
                            <span>Refresh Diff</span>
                        </Button>
                    ) : null}
                </div>
            </div>
        );
    }

    const allCollapsed = files.length > 0 && files.every((file) => collapsedFiles.has(file.path));
    const isActiveCollapsed = activeFile !== undefined && collapsedFiles.has(activeFile.path);
    const hasGitActions =
        onStageChanges !== undefined ||
        onUnstageChanges !== undefined ||
        onDiscardChanges !== undefined ||
        onCommitChanges !== undefined;
    const hasFileRowActions =
        onStageChanges !== undefined ||
        onUnstageChanges !== undefined ||
        onDiscardChanges !== undefined;
    const isVcsBusy = vcsBusyAction !== undefined;
    const allStaged = files.length > 0 && stagedCount === files.length;

    const showVcsFeedback = (kind: "success" | "error", text: string): void => {
        if (!mountedRef.current) {
            return;
        }
        setVcsFeedback({ kind, text });
        if (feedbackTimerRef.current !== null) {
            window.clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = null;
        }
        if (kind === "success") {
            feedbackTimerRef.current = window.setTimeout(() => {
                if (mountedRef.current) {
                    setVcsFeedback(undefined);
                }
                feedbackTimerRef.current = null;
            }, 6000);
        }
    };

    const handleSendReviewToAgent = (): void => {
        if (onSendReviewToAgent === undefined || unresolvedComments.length === 0) {
            return;
        }
        const reviewPrompt = [
            "Please address the following diff review comments:",
            ...unresolvedComments.map(
                (comment) => `- \`${comment.filePath}:${comment.line}\`: ${comment.body}`,
            ),
        ].join("\n");
        onSendReviewToAgent(threadId, reviewPrompt);
    };

    const handleStageAll = async (): Promise<void> => {
        if (onStageChanges === undefined || isVcsBusy) {
            return;
        }
        setVcsBusyAction("stage-all");
        setVcsFeedback(undefined);
        try {
            const result = await onStageChanges(threadId);
            showVcsFeedback(
                result.ok ? "success" : "error",
                result.summary.length > 0
                    ? result.summary
                    : result.ok
                      ? "Staged all changes."
                      : "Failed to stage changes.",
            );
        } catch (err: unknown) {
            showVcsFeedback("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) {
                setVcsBusyAction(undefined);
            }
        }
    };

    const handleStageFile = async (filePath: string): Promise<void> => {
        if (onStageChanges === undefined || isVcsBusy) {
            return;
        }
        setVcsBusyAction(`stage:${filePath}`);
        setVcsFeedback(undefined);
        try {
            const result = await onStageChanges(threadId, [filePath]);
            showVcsFeedback(
                result.ok ? "success" : "error",
                result.summary.length > 0
                    ? result.summary
                    : result.ok
                      ? `Staged ${filePath}.`
                      : `Failed to stage ${filePath}.`,
            );
        } catch (err: unknown) {
            showVcsFeedback("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) {
                setVcsBusyAction(undefined);
            }
        }
    };

    const handleUnstageFile = async (filePath: string): Promise<void> => {
        if (onUnstageChanges === undefined || isVcsBusy) {
            return;
        }
        setVcsBusyAction(`unstage:${filePath}`);
        setVcsFeedback(undefined);
        try {
            const result = await onUnstageChanges(threadId, [filePath]);
            showVcsFeedback(
                result.ok ? "success" : "error",
                result.summary.length > 0
                    ? result.summary
                    : result.ok
                      ? `Unstaged ${filePath}.`
                      : `Failed to unstage ${filePath}.`,
            );
        } catch (err: unknown) {
            showVcsFeedback("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) {
                setVcsBusyAction(undefined);
            }
        }
    };

    const handleDiscardFile = async (filePath: string): Promise<void> => {
        if (onDiscardChanges === undefined || isVcsBusy) {
            return;
        }
        setVcsBusyAction(`discard:${filePath}`);
        setVcsFeedback(undefined);
        try {
            const result = await onDiscardChanges(threadId, [filePath]);
            if (mountedRef.current) {
                setConfirmDiscardPath(undefined);
            }
            showVcsFeedback(
                result.ok ? "success" : "error",
                result.summary.length > 0
                    ? result.summary
                    : result.ok
                      ? `Discarded changes in ${filePath}.`
                      : `Failed to discard ${filePath}.`,
            );
        } catch (err: unknown) {
            showVcsFeedback("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) {
                setVcsBusyAction(undefined);
            }
        }
    };

    const handleDraftCommitMessage = (): void => {
        setCommitMessage(buildCommitDraft(files));
        commitInputRef.current?.focus();
    };

    const handleCommit = async (): Promise<void> => {
        const trimmed = commitMessage.trim();
        if (onCommitChanges === undefined || isVcsBusy || trimmed.length === 0) {
            return;
        }
        setVcsBusyAction("commit");
        setVcsFeedback(undefined);
        try {
            const stageAll = stagedCount === 0;
            const result = await onCommitChanges(threadId, trimmed, stageAll);
            if (result.ok) {
                if (mountedRef.current) {
                    setCommitMessage("");
                }
                const shortHash =
                    result.commitHash !== undefined && result.commitHash.length > 0
                        ? result.commitHash.slice(0, 7)
                        : undefined;
                const text =
                    shortHash !== undefined
                        ? result.summary.includes(shortHash)
                            ? result.summary
                            : `Committed ${shortHash}${result.summary.length > 0 ? ` · ${result.summary}` : ""}`
                        : result.summary.length > 0
                          ? result.summary
                          : "Changes committed.";
                showVcsFeedback("success", text);
            } else {
                showVcsFeedback(
                    "error",
                    result.summary.length > 0 ? result.summary : "Commit failed.",
                );
            }
        } catch (err: unknown) {
            showVcsFeedback("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) {
                setVcsBusyAction(undefined);
            }
        }
    };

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
                    {unresolvedComments.length > 0 && onSendReviewToAgent !== undefined ? (
                        <Button
                            variant="primary"
                            size="xs"
                            className="diff-send-review-btn"
                            data-testid="diff-send-review-btn"
                            title="Send all unresolved diff review comments to the agent"
                            onClick={handleSendReviewToAgent}
                        >
                            <SendIcon size={11} />
                            <span>Send Review ({unresolvedComments.length})</span>
                        </Button>
                    ) : null}

                    <button
                        type="button"
                        className={`diff-toggle-btn${activeIgnoreWs ? " diff-toggle-btn--active" : ""}`}
                        aria-pressed={activeIgnoreWs}
                        title={
                            activeIgnoreWs
                                ? "Ignoring whitespace changes (click to include)"
                                : "Showing whitespace changes (click to ignore)"
                        }
                        onClick={() => onToggleDiffIgnoreWhitespace?.(!activeIgnoreWs)}
                    >
                        <span>Ignore WS</span>
                    </button>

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

            {hasGitActions ? (
                <div className="diff-git-bar" data-testid="diff-git-bar">
                    <div className="diff-git-bar-top">
                        <div className="diff-git-bar-status">
                            <GitBranchIcon size={12} />
                            <span className="tabular-nums">
                                {stagedCount > 0
                                    ? `${stagedCount}/${files.length} staged`
                                    : `${files.length} ${files.length === 1 ? "file" : "files"} changed`}
                            </span>
                        </div>
                        <div className="diff-git-bar-actions">
                            {onStageChanges !== undefined ? (
                                <Button
                                    variant="secondary"
                                    size="xs"
                                    disabled={isVcsBusy || allStaged}
                                    title="Stage all changed files"
                                    onClick={() => void handleStageAll()}
                                >
                                    <span>
                                        {vcsBusyAction === "stage-all" ? "Staging..." : "Stage All"}
                                    </span>
                                </Button>
                            ) : null}
                            {onCommitChanges !== undefined ? (
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={isVcsBusy}
                                    title="Pre-fill a conventional commit message draft"
                                    onClick={handleDraftCommitMessage}
                                >
                                    <SparklesIcon size={11} />
                                    <span>Draft</span>
                                </Button>
                            ) : null}
                        </div>
                    </div>

                    {onCommitChanges !== undefined ? (
                        <form
                            className="diff-commit-form"
                            onSubmit={(event) => {
                                event.preventDefault();
                                void handleCommit();
                            }}
                        >
                            <input
                                ref={commitInputRef}
                                type="text"
                                className="ui-input ui-input--sm diff-commit-input"
                                aria-label="Commit message"
                                placeholder="Commit message..."
                                value={commitMessage}
                                disabled={isVcsBusy}
                                onChange={(event) => setCommitMessage(event.target.value)}
                            />
                            <Button
                                type="submit"
                                variant="primary"
                                size="xs"
                                className="diff-commit-submit-btn"
                                disabled={isVcsBusy || commitMessage.trim().length === 0}
                                title={
                                    stagedCount > 0
                                        ? `Commit ${stagedCount} staged ${stagedCount === 1 ? "file" : "files"}`
                                        : "Stage all changes and commit"
                                }
                            >
                                {vcsBusyAction === "commit" ? (
                                    <>
                                        <span className="diff-spinner" aria-hidden="true" />
                                        <span>Committing...</span>
                                    </>
                                ) : (
                                    <>
                                        <CheckIcon size={11} />
                                        <span>Commit</span>
                                    </>
                                )}
                            </Button>
                        </form>
                    ) : null}

                    {renderVcsFeedback()}
                </div>
            ) : null}

            <div className="diff-file-list" aria-label="Changed files">
                {files.map((file) => {
                    const badge = statusBadge(file.status);
                    const active = file.path === activeFile?.path;
                    const fileComments = comments.filter((c) => c.filePath === file.path).length;
                    const isFileCollapsed = collapsedFiles.has(file.path);
                    const isConfirmingDiscard = confirmDiscardPath === file.path;
                    const isFileStaged = file.staged === true;
                    return (
                        <div
                            key={file.path}
                            className={`diff-file-row${active ? " diff-file-row--active" : ""}`}
                        >
                            <button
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
                                    <span className="diff-file-path" dir="ltr" title={file.path}>
                                        {file.path}
                                    </span>
                                    {isFileStaged ? (
                                        <Badge variant="emerald" size="xs">
                                            Staged
                                        </Badge>
                                    ) : null}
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

                            {hasFileRowActions ? (
                                <div className="diff-file-row-actions">
                                    {isFileStaged && onUnstageChanges !== undefined ? (
                                        <button
                                            type="button"
                                            className="diff-file-action-btn"
                                            disabled={isVcsBusy}
                                            title={`Unstage ${file.path}`}
                                            onClick={() => void handleUnstageFile(file.path)}
                                        >
                                            {vcsBusyAction === `unstage:${file.path}`
                                                ? "..."
                                                : "Unstage"}
                                        </button>
                                    ) : !isFileStaged && onStageChanges !== undefined ? (
                                        <button
                                            type="button"
                                            className="diff-file-action-btn"
                                            disabled={isVcsBusy}
                                            title={`Stage ${file.path}`}
                                            onClick={() => void handleStageFile(file.path)}
                                        >
                                            {vcsBusyAction === `stage:${file.path}`
                                                ? "..."
                                                : "Stage"}
                                        </button>
                                    ) : null}

                                    {onDiscardChanges !== undefined ? (
                                        isConfirmingDiscard ? (
                                            <span className="diff-file-discard-confirm">
                                                <button
                                                    type="button"
                                                    className="diff-file-action-btn diff-file-action-btn--confirm"
                                                    disabled={isVcsBusy}
                                                    title={`Confirm discarding changes in ${file.path}`}
                                                    onClick={() =>
                                                        void handleDiscardFile(file.path)
                                                    }
                                                >
                                                    {vcsBusyAction === `discard:${file.path}`
                                                        ? "Discarding..."
                                                        : "Confirm discard?"}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="diff-file-action-btn diff-file-action-btn--cancel"
                                                    aria-label="Cancel discard"
                                                    title="Cancel discard"
                                                    disabled={isVcsBusy}
                                                    onClick={() => setConfirmDiscardPath(undefined)}
                                                >
                                                    <XIcon size={10} />
                                                </button>
                                            </span>
                                        ) : (
                                            <button
                                                type="button"
                                                className="diff-file-action-btn diff-file-action-btn--danger"
                                                disabled={isVcsBusy}
                                                title={`Discard changes in ${file.path}`}
                                                onClick={() => setConfirmDiscardPath(file.path)}
                                            >
                                                Discard
                                            </button>
                                        )
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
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
