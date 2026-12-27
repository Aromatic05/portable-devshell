import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    Fragment,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import { buildSplitDiffRows, parseUnifiedPatch, type ParsedDiffLine } from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import { inferLanguageFromPath, tokenizeLine } from "../../lib/syntax.js";
import "../../styles/panels.css";
import type { BadgeVariant } from "../ui/Badge.js";
import * as Ic from "../ui/Icons.js";
import { Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Btn, ConfirmButton, CopyButton, Tag } from "../ui/Primitives.js";

export type VcsBranchEntry = C.VcsBranchInfo;

export interface DiffPanelProps {
    threadId?: string;
    executionMode?: C.ExecutionMode;
    client: HarnessClient;
    files: readonly C.DiffFileRecord[];
    comments: readonly C.DiffCommentRecord[];
    vcsBranches?: readonly VcsBranchEntry[];
    compareBaseRef?: string;
    globalSettings?: C.GlobalSettings;
    diffIgnoreWhitespace?: boolean;
    onChangeCompareBaseRef?: (baseRef: string | undefined) => void;
    onToggleDiffIgnoreWhitespace?: (ignore: boolean) => void;
    onRefreshDiff: (threadId: string) => void;
    onRefreshDiffAndVcs: (threadId: string) => void;
    onSafe: <T>(p: Promise<T>) => Promise<T | void>;
}

const HEAD_REF = "__head__";
const STATUS_META: Record<C.DiffFileRecord["status"], [string, BadgeVariant]> = {
    added: ["A", "emerald"],
    deleted: ["D", "rose"],
    renamed: ["R", "violet"],
    modified: ["M", "amber"],
};

function renderDiffCode(line: ParsedDiffLine, lang: string) {
    if (line.kind === "hunk" || line.kind === "meta") return line.content;
    const prefix = /^[+\- ]/u.test(line.content) ? line.content[0] : "";
    const tokens = tokenizeLine(prefix ? line.content.slice(1) : line.content, lang);
    return (
        <>
            {prefix && <span className="diff-prefix">{prefix}</span>}
            {tokens.map((t, i) =>
                t.kind === "plain" ? (
                    <Fragment key={i}>{t.value}</Fragment>
                ) : (
                    <span key={i} className={`tok-${t.kind}`}>
                        {t.value}
                    </span>
                ),
            )}
        </>
    );
}

const buildCommitDraft = (files: readonly C.DiffFileRecord[]): string => {
    if (!files.length) return "";
    const names = files.slice(0, 3).map((f) => f.path.split("/").pop() || f.path);
    const verb = files.every((f) => f.status === "added")
        ? "add"
        : files.every((f) => f.status === "deleted")
          ? "remove"
          : "update";
    return `chore: ${verb} ${files.length} ${files.length === 1 ? "file" : "files"} (${names.join(", ")}${files.length > 3 ? `, +${files.length - 3} more` : ""})`;
};

export function DiffPanel({
    threadId,
    executionMode,
    client,
    files,
    comments,
    vcsBranches,
    compareBaseRef,
    globalSettings,
    diffIgnoreWhitespace,
    onChangeCompareBaseRef,
    onToggleDiffIgnoreWhitespace,
    onRefreshDiff,
    onRefreshDiffAndVcs,
    onSafe,
}: DiffPanelProps) {
    const { t } = useI18n();
    const [selectedPath, setSelectedPath] = useState<string | undefined>(files[0]?.path);
    const [viewMode, setViewMode] = useState<"unified" | "split">(() =>
        globalSettings?.diffLayout === "split" ? "split" : "unified",
    );
    const [wordWrap, setWordWrap] = useState(() => globalSettings?.wordWrap ?? true);
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const [commentTarget, setCommentTarget] = useState<
        { index: number; line: number } | undefined
    >();
    const [commentBody, setCommentBody] = useState("");
    const [editId, setEditId] = useState<string | undefined>();
    const [editBody, setEditBody] = useState("");
    const [commitMsg, setCommitMsg] = useState("");
    const [vcsBusy, setVcsBusy] = useState<string | undefined>();
    const [feedback, setFeedback] = useState<
        { kind: "success" | "error"; text: string } | undefined
    >();

    const linesRef = useRef<HTMLDivElement | null>(null);
    const commitRef = useRef<HTMLInputElement | null>(null);
    const fbTimer = useRef<number | null>(null);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            if (fbTimer.current !== null) window.clearTimeout(fbTimer.current);
        };
    }, []);
    useEffect(() => {
        if (globalSettings?.diffLayout !== undefined)
            setViewMode(globalSettings.diffLayout === "split" ? "split" : "unified");
    }, [globalSettings?.diffLayout]);
    useEffect(() => {
        if (globalSettings?.wordWrap !== undefined) setWordWrap(globalSettings.wordWrap);
    }, [globalSettings?.wordWrap]);
    useEffect(() => {
        if (!files.length) {
            setSelectedPath(undefined);
            return;
        }
        if (!selectedPath || !files.some((f) => f.path === selectedPath))
            setSelectedPath(files[0].path);
    }, [files, selectedPath]);
    useEffect(() => {
        setCommentTarget(undefined);
        setCommentBody("");
        setEditId(undefined);
        setEditBody("");
    }, [selectedPath, threadId]);
    useEffect(() => {
        setCollapsed(new Set());
        setCommitMsg("");
        setFeedback(undefined);
    }, [threadId]);

    const compareOpts = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: HEAD_REF,
                label: t("Working tree (HEAD)"),
                description: t("Uncommitted local changes"),
                icon: <Ic.GitBranchIcon size={12} />,
            },
        ];
        const seen = new Set<string>();
        for (const b of vcsBranches ?? []) {
            if (seen.has(b.name)) continue;
            seen.add(b.name);
            opts.push({
                value: b.name,
                label: b.name,
                description: b.current ? t("current branch") : b.remote ? t("remote") : t("local"),
                icon: <Ic.GitBranchIcon size={12} />,
            });
        }
        if (compareBaseRef && !seen.has(compareBaseRef))
            opts.push({
                value: compareBaseRef,
                label: compareBaseRef,
                description: t("custom ref"),
                icon: <Ic.GitBranchIcon size={12} />,
            });
        return opts;
    }, [vcsBranches, compareBaseRef, t]);

    const activeFile = useMemo(
        () => files.find((f) => f.path === selectedPath) ?? files[0],
        [files, selectedPath],
    );
    const activeLang = useMemo(
        () => (activeFile ? inferLanguageFromPath(activeFile.path) : ""),
        [activeFile],
    );
    const parsedLines = useMemo(
        () => (activeFile ? parseUnifiedPatch(activeFile.patch) : []),
        [activeFile],
    );
    const splitRows = useMemo(
        () => (viewMode === "split" ? buildSplitDiffRows(parsedLines) : []),
        [viewMode, parsedLines],
    );
    const unresolved = useMemo(() => comments.filter((c) => !c.resolved), [comments]);
    const stagedCount = useMemo(() => files.filter((f) => f.staged).length, [files]);
    const ignoreWs = diffIgnoreWhitespace ?? globalSettings?.diffIgnoreWhitespace ?? true;

    const { byIndex, unmatched } = useMemo(() => {
        const map = new Map<number, C.DiffCommentRecord[]>(),
            newIdx = new Map<number, number>(),
            delIdx = new Map<number, number>();
        parsedLines.forEach((l, i) => {
            if (
                (l.kind === "add" || l.kind === "context") &&
                l.newLine !== undefined &&
                !newIdx.has(l.newLine)
            )
                newIdx.set(l.newLine, i);
            else if (l.kind === "del" && l.oldLine !== undefined && !delIdx.has(l.oldLine))
                delIdx.set(l.oldLine, i);
        });
        const extra: C.DiffCommentRecord[] = [];
        for (const c of activeFile ? comments.filter((x) => x.filePath === activeFile.path) : []) {
            const ti = newIdx.get(c.line) ?? delIdx.get(c.line);
            if (ti === undefined) extra.push(c);
            else map.set(ti, [...(map.get(ti) ?? []), c]);
        }
        return { byIndex: map, unmatched: extra };
    }, [parsedLines, comments, activeFile]);

    if (!threadId)
        return (
            <div className="empty-panel-state">
                <Ic.FileDiffIcon size={16} />
                <span>{t("Select a session to review file changes.")}</span>
            </div>
        );

    const renderCompare = () =>
        onChangeCompareBaseRef || vcsBranches?.length ? (
            <PopoverMenu
                className="diff-compare-menu"
                ariaLabel={t("Compare diff against branch")}
                value={compareBaseRef || HEAD_REF}
                options={compareOpts}
                disabled={!onChangeCompareBaseRef}
                size="sm"
                searchable={compareOpts.length > 6}
                searchPlaceholder={t("Filter branches...")}
                onChange={(v) => onChangeCompareBaseRef?.(v === HEAD_REF ? undefined : v)}
            />
        ) : null;

    const renderFb = () =>
        feedback ? (
            <div
                className={`diff-vcs-feedback diff-vcs-feedback--${feedback.kind}`}
                role={feedback.kind === "error" ? "alert" : "status"}
                data-testid="diff-vcs-feedback"
            >
                <span className="diff-vcs-feedback-text">{feedback.text}</span>
                <button
                    type="button"
                    className="diff-vcs-feedback-close"
                    aria-label={t("Dismiss message")}
                    onClick={() => setFeedback(undefined)}
                >
                    <Ic.XIcon size={11} />
                </button>
            </div>
        ) : null;

    if (!files.length) {
        return (
            <div className="empty-panel-state">
                <Ic.FileDiffIcon size={16} />
                <span>
                    {compareBaseRef
                        ? t("No differences against {ref}.", { ref: compareBaseRef })
                        : t("No file changes yet.")}
                </span>
                {renderFb()}
                <div className="diff-empty-actions">
                    {renderCompare()}
                    {onToggleDiffIgnoreWhitespace && (
                        <button
                            type="button"
                            className={`diff-toggle-btn${ignoreWs ? " diff-toggle-btn--active" : ""}`}
                            aria-pressed={ignoreWs}
                            onClick={() => onToggleDiffIgnoreWhitespace(!ignoreWs)}
                        >
                            <span>{t("Ignore WS")}</span>
                        </button>
                    )}
                    <Btn
                        icon={<Ic.RefreshIcon size={12} />}
                        onClick={() => onRefreshDiff(threadId)}
                    >
                        {t("Refresh Diff")}
                    </Btn>
                </div>
            </div>
        );
    }

    const pushFb = (kind: "success" | "error", text: string) => {
        if (!mounted.current) return;
        setFeedback({ kind, text });
        if (fbTimer.current !== null) {
            window.clearTimeout(fbTimer.current);
            fbTimer.current = null;
        }
        if (kind === "success")
            fbTimer.current = window.setTimeout(() => {
                if (mounted.current) setFeedback(undefined);
                fbTimer.current = null;
            }, 6000);
    };

    const runVcs = async (
        tag: string,
        fn: () => Promise<C.VcsMutationResult>,
        okFb: string,
        errFb: string,
        onOk?: (r: C.VcsMutationResult) => string | void,
    ) => {
        if (vcsBusy) return;
        setVcsBusy(tag);
        setFeedback(undefined);
        try {
            const res = await fn();
            onRefreshDiffAndVcs(threadId);
            const custom = res.ok ? onOk?.(res) : undefined;
            pushFb(res.ok ? "success" : "error", custom || res.summary || (res.ok ? okFb : errFb));
        } catch (err: unknown) {
            pushFb("error", err instanceof Error ? err.message : String(err));
        } finally {
            if (mounted.current) setVcsBusy(undefined);
        }
    };

    const toggleCollapse = (p: string) =>
        setCollapsed((prev) => {
            const n = new Set(prev);
            if (n.has(p)) n.delete(p);
            else n.add(p);
            return n;
        });
    const allCollapsed = files.every((f) => collapsed.has(f.path));
    const activeCollapsed = Boolean(activeFile && collapsed.has(activeFile.path));

    const submitComment = (sendToAgent: boolean) => {
        const body = commentBody.trim();
        if (!activeFile || !commentTarget || !body) return;
        void onSafe(
            client.addDiffComment({
                threadId,
                filePath: activeFile.path,
                line: commentTarget.line,
                body,
                sendToAgent,
            }),
        );
        setCommentBody("");
        setCommentTarget(undefined);
        if (linesRef.current) linesRef.current.scrollLeft = 0;
    };
    const saveEdit = (cid: string) => {
        if (!editBody.trim()) return;
        void onSafe(client.editDiffComment(threadId, cid, editBody.trim()));
        setEditId(undefined);
        setEditBody("");
    };
    const onCommentKey = (
        e: KeyboardEvent<HTMLTextAreaElement>,
        onSave: () => void,
        onCancel: () => void,
    ) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSave();
        }
    };

    const renderCommentEditor = (opts: {
        rows: number;
        ariaLabel: string;
        placeholder?: string;
        value: string;
        onChange: (v: string) => void;
        onCancel: () => void;
        onSubmit: () => void;
        actionsClass: string;
        extraActions?: ReactNode;
        submitLabel: string;
        submitIcon?: ReactNode;
    }) => (
        <>
            <Textarea
                rows={opts.rows}
                autoFocus
                aria-label={opts.ariaLabel}
                placeholder={opts.placeholder}
                value={opts.value}
                onChange={(e) => opts.onChange(e.target.value)}
                onKeyDown={(e) => onCommentKey(e, opts.onSubmit, opts.onCancel)}
            />
            <div className={opts.actionsClass}>
                <Btn variant="ghost" onClick={opts.onCancel}>
                    {t("Cancel")}
                </Btn>
                {opts.extraActions}
                <Btn
                    variant="primary"
                    icon={opts.submitIcon}
                    disabled={!opts.value.trim()}
                    onClick={opts.onSubmit}
                >
                    {opts.submitLabel}
                </Btn>
            </div>
        </>
    );

    const renderComment = (c: C.DiffCommentRecord) => (
        <div
            key={c.id}
            className={`diff-comment-thread${c.resolved ? " diff-comment-thread--resolved" : ""}`}
        >
            <div className="diff-comment-meta">
                <div className="diff-comment-meta-left">
                    <Ic.MessageSquareIcon size={11} />
                    <span className="mono tabular-nums">L{c.line}</span>
                    <Tag variant={c.resolved ? "emerald" : "blue"}>
                        {c.resolved ? t("resolved") : t("review note")}
                    </Tag>
                </div>
                <div className="diff-comment-actions">
                    {editId !== c.id && (
                        <button
                            type="button"
                            className="diff-comment-icon-btn"
                            aria-label={t("Edit comment")}
                            title={t("Edit comment")}
                            onClick={() => {
                                setEditId(c.id);
                                setEditBody(c.body);
                            }}
                        >
                            <Ic.PencilIcon size={11} />
                        </button>
                    )}
                    <button
                        type="button"
                        className="diff-comment-icon-btn diff-comment-icon-btn--danger"
                        aria-label={t("Delete comment")}
                        title={t("Delete comment")}
                        onClick={() => void onSafe(client.deleteDiffComment(threadId, c.id))}
                    >
                        <Ic.TrashIcon size={11} />
                    </button>
                    <button
                        type="button"
                        className="diff-resolve-btn"
                        aria-pressed={c.resolved}
                        onClick={() =>
                            void onSafe(client.resolveDiffComment(threadId, c.id, !c.resolved))
                        }
                    >
                        <Ic.CheckIcon size={11} />
                        <span>{c.resolved ? t("Reopen") : t("Resolve")}</span>
                    </button>
                </div>
            </div>
            {editId === c.id ? (
                <div className="diff-comment-edit-box">
                    {renderCommentEditor({
                        rows: 2,
                        ariaLabel: t("Edit diff review comment"),
                        value: editBody,
                        onChange: setEditBody,
                        onCancel: () => {
                            setEditId(undefined);
                            setEditBody("");
                        },
                        onSubmit: () => saveEdit(c.id),
                        actionsClass: "diff-comment-edit-actions",
                        submitLabel: t("Update"),
                    })}
                </div>
            ) : (
                <div className="diff-comment-text">{c.body}</div>
            )}
        </div>
    );

    const renderCommentBox = (line: number) => (
        <div className="diff-comment-box" data-testid="diff-comment-box">
            <div className="diff-comment-box-label">
                {t("Review comment on")}{" "}
                <code className="mono">
                    {activeFile?.path}:{line}
                </code>
            </div>
            {renderCommentEditor({
                rows: 3,
                ariaLabel: t("Diff review comment"),
                placeholder: t("Write review feedback... (⌘Enter to send, Esc to cancel)"),
                value: commentBody,
                onChange: setCommentBody,
                onCancel: () => {
                    setCommentTarget(undefined);
                    setCommentBody("");
                },
                onSubmit: () => submitComment(true),
                actionsClass: "diff-comment-box-actions",
                extraActions: (
                    <Btn disabled={!commentBody.trim()} onClick={() => submitComment(false)}>
                        {t("Save")}
                    </Btn>
                ),
                submitLabel: t("Send to Agent"),
                submitIcon: <Ic.SendIcon size={11} />,
            })}
        </div>
    );

    const toggleLine = (index: number, line?: number) => {
        if (line === undefined) return;
        setCommentTarget((p) => (p?.index === index ? undefined : { index, line }));
        setCommentBody("");
    };

    return (
        <div className="diff-panel" data-testid="diff-panel">
            <div className="diff-toolbar diff-toolbar--extended">
                <div className="diff-toolbar-left">
                    <div
                        className="segmented-control"
                        role="group"
                        aria-label={t("Diff view mode")}
                    >
                        {(["unified", "split"] as const).map((m) => (
                            <button
                                key={m}
                                type="button"
                                className={`segmented-btn${viewMode === m ? " segmented-btn--active" : ""}`}
                                onClick={() => setViewMode(m)}
                            >
                                {m === "unified" ? t("Unified") : t("Split")}
                            </button>
                        ))}
                    </div>
                    {renderCompare()}
                </div>
                <div className="diff-toolbar-right">
                    {unresolved.length > 0 && (
                        <Btn
                            variant="primary"
                            icon={<Ic.SendIcon size={11} />}
                            className="diff-send-review-btn"
                            testId="diff-send-review-btn"
                            onClick={() =>
                                void onSafe(
                                    client.sendMessage({
                                        threadId,
                                        mode: "followUp",
                                        executionMode: executionMode ?? "local-hybrid",
                                        message: [
                                            "Please address the following diff review comments:",
                                            ...unresolved.map(
                                                (c) => `- \`${c.filePath}:${c.line}\`: ${c.body}`,
                                            ),
                                        ].join("\n"),
                                    }),
                                )
                            }
                        >
                            {t("Send Review ({count})", { count: unresolved.length })}
                        </Btn>
                    )}
                    {(
                        [
                            [
                                "ws",
                                t("Ignore WS"),
                                ignoreWs,
                                undefined,
                                () => onToggleDiffIgnoreWhitespace?.(!ignoreWs),
                            ],
                            [
                                "wrap",
                                t("Wrap"),
                                wordWrap,
                                t("Toggle word wrap"),
                                () => setWordWrap((p) => !p),
                            ],
                            [
                                "collapse",
                                allCollapsed ? t("Expand All") : t("Collapse All"),
                                undefined,
                                allCollapsed ? t("Expand all files") : t("Collapse all files"),
                                () =>
                                    setCollapsed(
                                        allCollapsed
                                            ? new Set()
                                            : new Set(files.map((f) => f.path)),
                                    ),
                            ],
                        ] as const
                    ).map(([k, label, active, aria, onClick]) => (
                        <button
                            key={k}
                            type="button"
                            className={`diff-toggle-btn${active ? " diff-toggle-btn--active" : ""}`}
                            aria-pressed={active}
                            aria-label={aria}
                            onClick={onClick}
                        >
                            <span>{label}</span>
                        </button>
                    ))}
                    <Btn
                        variant="ghost"
                        icon={<Ic.RefreshIcon size={12} />}
                        aria-label={t("Refresh diff")}
                        onClick={() => onRefreshDiff(threadId)}
                    >
                        {t("Refresh")}
                    </Btn>
                </div>
            </div>

            <div className="diff-git-bar" data-testid="diff-git-bar">
                <div className="diff-git-bar-top">
                    <div className="diff-git-bar-status">
                        <Ic.GitBranchIcon size={12} />
                        <span className="tabular-nums">
                            {stagedCount > 0
                                ? t("{staged}/{total} staged", {
                                      staged: stagedCount,
                                      total: files.length,
                                  })
                                : t(
                                      files.length === 1
                                          ? "{count} file changed"
                                          : "{count} files changed",
                                      { count: files.length },
                                  )}
                        </span>
                    </div>
                    <div className="diff-git-bar-actions">
                        {(
                            [
                                [
                                    "stage-all",
                                    "secondary",
                                    Boolean(vcsBusy) || stagedCount === files.length,
                                    vcsBusy === "stage-all" ? t("Staging...") : t("Stage All"),
                                    () =>
                                        void runVcs(
                                            "stage-all",
                                            () => client.stageThreadChanges(threadId),
                                            t("Staged all changes."),
                                            t("Failed to stage changes."),
                                        ),
                                ],
                                [
                                    "gen-msg",
                                    "ghost",
                                    Boolean(vcsBusy),
                                    vcsBusy === "gen-msg" ? t("Generating...") : t("AI Commit Msg"),
                                    () => {
                                        if (vcsBusy) return;
                                        setVcsBusy("gen-msg");
                                        setFeedback(undefined);
                                        void client
                                            .generateCommitMessage(threadId)
                                            .then(
                                                (r) => r?.message?.trim(),
                                                () => "",
                                            )
                                            .then((msg) => {
                                                if (!mounted.current) return;
                                                setCommitMsg(msg || buildCommitDraft(files));
                                                commitRef.current?.focus();
                                                setVcsBusy(undefined);
                                            });
                                    },
                                    <Ic.SparklesIcon key="s" size={11} />,
                                    "diff-ai-commit-btn",
                                ],
                                [
                                    "push",
                                    "ghost",
                                    Boolean(vcsBusy),
                                    vcsBusy === "push" ? t("Pushing...") : t("Push"),
                                    () =>
                                        void runVcs(
                                            "push",
                                            () => client.pushThreadChanges(threadId),
                                            t("Pushed changes to remote."),
                                            t("Failed to push changes."),
                                        ),
                                    undefined,
                                    "diff-push-btn",
                                ],
                                [
                                    "pr",
                                    "ghost",
                                    Boolean(vcsBusy),
                                    vcsBusy === "pr" ? t("Creating PR...") : t("Create PR"),
                                    () =>
                                        void runVcs(
                                            "pr",
                                            () => client.createPullRequest(threadId),
                                            t("Pull request created."),
                                            t("Failed to create pull request."),
                                            (r) =>
                                                r.prUrl
                                                    ? `${r.summary || "PR created"} · ${r.prUrl}`
                                                    : undefined,
                                        ),
                                    undefined,
                                    "diff-create-pr-btn",
                                ],
                            ] as readonly (readonly [
                                string,
                                "secondary" | "ghost",
                                boolean,
                                string,
                                () => void,
                                ReactNode?,
                                string?,
                            ])[]
                        ).map(([k, variant, disabled, label, onClick, icon, testId]) => (
                            <Btn
                                key={k}
                                variant={variant}
                                icon={icon}
                                testId={testId}
                                disabled={disabled}
                                onClick={onClick}
                            >
                                {label}
                            </Btn>
                        ))}
                    </div>
                </div>
                <form
                    className="diff-commit-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!commitMsg.trim()) return;
                        void runVcs(
                            "commit",
                            () =>
                                client.commitThreadChanges(
                                    threadId,
                                    commitMsg.trim(),
                                    stagedCount === 0,
                                ),
                            t("Changes committed."),
                            t("Commit failed."),
                            (r) => {
                                if (mounted.current) setCommitMsg("");
                                const h = r.commitHash?.slice(0, 7);
                                return h
                                    ? r.summary.includes(h)
                                        ? r.summary
                                        : `Committed ${h}${r.summary ? ` · ${r.summary}` : ""}`
                                    : undefined;
                            },
                        );
                    }}
                >
                    <input
                        ref={commitRef}
                        type="text"
                        className="ui-input ui-input--sm diff-commit-input"
                        aria-label={t("Commit message")}
                        placeholder={t("Commit message...")}
                        value={commitMsg}
                        disabled={Boolean(vcsBusy)}
                        onChange={(e) => setCommitMsg(e.target.value)}
                    />
                    <Btn
                        type="submit"
                        variant="primary"
                        className="diff-commit-submit-btn"
                        disabled={Boolean(vcsBusy) || !commitMsg.trim()}
                        icon={
                            vcsBusy === "commit" ? (
                                <span className="diff-spinner" aria-hidden="true" />
                            ) : (
                                <Ic.CheckIcon size={11} />
                            )
                        }
                    >
                        {vcsBusy === "commit" ? t("Committing...") : t("Commit")}
                    </Btn>
                </form>
                {renderFb()}
            </div>

            <div className="diff-file-list" aria-label={t("Changed files")}>
                {files.map((f) => {
                    const [letter, variant] = STATUS_META[f.status];
                    const active = f.path === activeFile?.path;
                    const fc = comments.filter((c) => c.filePath === f.path).length;
                    return (
                        <div
                            key={f.path}
                            className={`diff-file-row${active ? " diff-file-row--active" : ""}`}
                        >
                            <button
                                type="button"
                                className={`diff-file-btn${active ? " diff-file-btn--active" : ""}`}
                                onClick={() => {
                                    if (active && collapsed.has(f.path)) toggleCollapse(f.path);
                                    setSelectedPath(f.path);
                                }}
                            >
                                <div className="diff-file-btn-left">
                                    <Tag variant={variant} mono>
                                        {letter}
                                    </Tag>
                                    <span className="diff-file-path" dir="ltr" title={f.path}>
                                        {f.path}
                                    </span>
                                    {f.staged && <Tag variant="emerald">{t("Staged")}</Tag>}
                                </div>
                                <div className="diff-stats tabular-nums">
                                    {fc > 0 && (
                                        <Tag variant="blue" mono>
                                            {fc}
                                        </Tag>
                                    )}
                                    <span className="diff-add-stat">+{f.additions}</span>
                                    <span className="diff-del-stat">-{f.deletions}</span>
                                </div>
                            </button>
                            <div className="diff-file-row-actions">
                                <CopyButton
                                    text={f.path}
                                    label={t("Copy {path}", { path: f.path })}
                                    title={t("Copy file path")}
                                    iconOnly
                                    className="diff-file-copy-btn"
                                />
                                <button
                                    type="button"
                                    className="diff-file-action-btn"
                                    disabled={Boolean(vcsBusy)}
                                    onClick={() =>
                                        void runVcs(
                                            `${f.staged ? "unstage" : "stage"}:${f.path}`,
                                            () =>
                                                f.staged
                                                    ? client.unstageThreadChanges(threadId, [
                                                          f.path,
                                                      ])
                                                    : client.stageThreadChanges(threadId, [f.path]),
                                            `${f.staged ? "Unstaged" : "Staged"} ${f.path}.`,
                                            `Failed to ${f.staged ? "unstage" : "stage"} ${f.path}.`,
                                        )
                                    }
                                >
                                    {vcsBusy === `${f.staged ? "unstage" : "stage"}:${f.path}`
                                        ? "..."
                                        : f.staged
                                          ? t("Unstage")
                                          : t("Stage")}
                                </button>
                                <ConfirmButton
                                    label={t("Discard")}
                                    confirmLabel={
                                        vcsBusy === `discard:${f.path}`
                                            ? t("Discarding...")
                                            : t("Confirm discard?")
                                    }
                                    className="diff-file-action-btn diff-file-action-btn--danger"
                                    confirmWrapClass="diff-file-discard-confirm"
                                    confirmClassName="diff-file-action-btn diff-file-action-btn--confirm"
                                    cancelClassName="diff-file-action-btn diff-file-action-btn--cancel"
                                    cancelAriaLabel={t("Cancel discard")}
                                    cancelIcon={<Ic.XIcon size={10} />}
                                    disabled={Boolean(vcsBusy)}
                                    resetKey={`${threadId}:${f.path}`}
                                    onConfirm={() =>
                                        runVcs(
                                            `discard:${f.path}`,
                                            () => client.discardThreadChanges(threadId, [f.path]),
                                            `Discarded changes in ${f.path}.`,
                                            `Failed to discard ${f.path}.`,
                                        )
                                    }
                                />
                            </div>
                        </div>
                    );
                })}
            </div>

            {activeFile && (
                <div className="diff-viewer">
                    <div className="diff-viewer-header" dir="ltr">
                        <div className="diff-viewer-header-left">
                            <button
                                type="button"
                                className="diff-collapse-btn"
                                aria-expanded={!activeCollapsed}
                                aria-label={
                                    activeCollapsed
                                        ? `Expand ${activeFile.path}`
                                        : `Collapse ${activeFile.path}`
                                }
                                onClick={() => toggleCollapse(activeFile.path)}
                            >
                                {activeCollapsed ? (
                                    <Ic.ChevronRightIcon size={12} />
                                ) : (
                                    <Ic.ChevronDownIcon size={12} />
                                )}
                            </button>
                            <span className="diff-viewer-filename" title={activeFile.path}>
                                {activeFile.path}
                            </span>
                        </div>
                        <div className="diff-viewer-header-right">
                            <CopyButton
                                text={activeFile.path}
                                label={t("Copy file path")}
                                iconOnly
                                className="diff-copy-btn"
                            />
                        </div>
                    </div>
                    {activeCollapsed ? (
                        <button
                            type="button"
                            className="diff-collapsed-notice"
                            onClick={() => toggleCollapse(activeFile.path)}
                        >
                            {t("Diff collapsed (+{add} -{del}) · Click to expand", {
                                add: activeFile.additions,
                                del: activeFile.deletions,
                            })}
                        </button>
                    ) : !parsedLines.length ? (
                        <div className="diff-empty-patch">
                            {t("Patch preview unavailable (+{add} -{del}).", {
                                add: activeFile.additions,
                                del: activeFile.deletions,
                            })}
                        </div>
                    ) : viewMode === "split" ? (
                        <div
                            ref={linesRef}
                            className={`diff-lines diff-lines--split${wordWrap ? " diff-lines--wrap" : ""}`}
                            dir="ltr"
                            data-testid="diff-split-view"
                        >
                            <div className="diff-split-inner">
                                {splitRows.map((row, ri) => {
                                    if (row.kind === "hunk" || row.kind === "meta")
                                        return (
                                            <div
                                                key={`sh-${ri}`}
                                                className={`diff-split-hunk${row.kind === "meta" ? " diff-split-meta" : ""}`}
                                            >
                                                {row.hunkLine?.content ?? ""}
                                            </div>
                                        );
                                    const rowComms = [
                                        ...(row.left ? (byIndex.get(row.left.index) ?? []) : []),
                                        ...(row.right && row.right.index !== row.left?.index
                                            ? (byIndex.get(row.right.index) ?? [])
                                            : []),
                                    ];
                                    const activeC =
                                        commentTarget &&
                                        (commentTarget.index === row.left?.index ||
                                            commentTarget.index === row.right?.index)
                                            ? commentTarget
                                            : undefined;
                                    return (
                                        <Fragment key={`sr-${ri}`}>
                                            <div className="diff-split-row">
                                                {[row.left, row.right].map((cell, side) => (
                                                    <button
                                                        key={side}
                                                        type="button"
                                                        disabled={
                                                            !cell ||
                                                            cell.line.commentLine === undefined
                                                        }
                                                        className={`diff-split-cell${!cell ? " diff-split-cell--empty" : side === 0 && cell.line.kind === "del" ? " diff-line--del" : side === 1 && cell.line.kind === "add" ? " diff-line--add" : ""}`}
                                                        onClick={() =>
                                                            cell &&
                                                            toggleLine(
                                                                cell.index,
                                                                cell.line.commentLine,
                                                            )
                                                        }
                                                    >
                                                        <span className="diff-line-num tabular-nums">
                                                            {side === 0
                                                                ? (cell?.line.oldLine ?? "")
                                                                : (cell?.line.newLine ?? "")}
                                                        </span>
                                                        <span className="diff-line-code">
                                                            {cell
                                                                ? renderDiffCode(
                                                                      cell.line,
                                                                      activeLang,
                                                                  )
                                                                : ""}
                                                        </span>
                                                    </button>
                                                ))}
                                            </div>
                                            {rowComms.map(renderComment)}
                                            {activeC && renderCommentBox(activeC.line)}
                                        </Fragment>
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <div
                            ref={linesRef}
                            className={`diff-lines${wordWrap ? " diff-lines--wrap" : ""}`}
                            dir="ltr"
                        >
                            <div className="diff-lines-inner">
                                {parsedLines.map((line, i) => {
                                    const nonInter = line.kind === "hunk" || line.kind === "meta";
                                    const aria =
                                        nonInter || line.commentLine === undefined
                                            ? line.kind === "meta"
                                                ? "Diff metadata"
                                                : "Diff hunk header"
                                            : line.kind === "add"
                                              ? `Comment on added line ${line.commentLine}`
                                              : line.kind === "del"
                                                ? `Comment on deleted line ${line.commentLine}`
                                                : `Comment on line ${line.commentLine}`;
                                    return (
                                        <Fragment key={`${activeFile.path}-${i}`}>
                                            <button
                                                type="button"
                                                className={`diff-line${line.kind !== "context" ? ` diff-line--${line.kind}` : ""}`}
                                                disabled={nonInter}
                                                aria-label={aria}
                                                onClick={() =>
                                                    !nonInter && toggleLine(i, line.commentLine)
                                                }
                                            >
                                                <span className="diff-line-num tabular-nums">
                                                    {line.oldLine ?? ""}
                                                </span>
                                                <span className="diff-line-num tabular-nums">
                                                    {line.newLine ?? ""}
                                                </span>
                                                <span className="diff-line-add-btn">
                                                    {nonInter ? "" : "+"}
                                                </span>
                                                <span className="diff-line-code">
                                                    {renderDiffCode(line, activeLang)}
                                                </span>
                                            </button>
                                            {(byIndex.get(i) ?? []).map(renderComment)}
                                            {!nonInter &&
                                                line.commentLine !== undefined &&
                                                commentTarget?.index === i &&
                                                renderCommentBox(line.commentLine)}
                                        </Fragment>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                    {!activeCollapsed && unmatched.length > 0 && (
                        <div className="diff-unmatched-footer">
                            <div className="diff-unmatched-title">
                                {t("Additional comments ({count})", { count: unmatched.length })}
                            </div>
                            {unmatched.map(renderComment)}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
