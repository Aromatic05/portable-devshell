import { selectSessionWorkspace } from "@portable-devshell/harness-client-runtime";
import type {
    CheckpointInfo,
    DiffComment,
    GitDiffFile,
    LinkedPr,
    PrCheckItem,
    StackedGitActionKind,
} from "@portable-devshell/harness-contracts";
import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type MutableRefObject,
    type ReactNode,
} from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatRelativeTime } from "../../lib/format.js";
import s from "../../styles/Inspector.module.css";
import * as I from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    CopyButton,
    IconBtn,
    Input,
    SegmentedControl,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
    type BadgeVariant,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import { GitConflictBanner, PrChecksBar, StackedCommitControls } from "./DiffBanners.js";
import { DiffFileBody, type CommentTarget, type DiffDragState } from "./DiffFileBody.js";
import {
    computeFilePatchHash,
    formatConflictResolvePrompt,
    formatFailedCiFixPrompt,
    formatLineRangeLabel,
    formatReviewCommentsPrompt,
    isCheckpointRef,
    isSafeHttpUrl,
    loadViewedMap,
    saveViewedMap,
} from "./DiffUtils.js";

const DIFF_STATUS_BADGE: Readonly<Record<GitDiffFile["status"], readonly [string, BadgeVariant]>> =
    {
        added: ["A", "emerald"],
        untracked: ["U", "emerald"],
        modified: ["M", "amber"],
        deleted: ["D", "rose"],
        renamed: ["R", "blue"],
    };

function DiffSection({
    title,
    count,
    open,
    onToggle,
    children,
}: {
    readonly title: string;
    readonly count: number;
    readonly open: boolean;
    readonly onToggle: () => void;
    readonly children: ReactNode;
}) {
    return (
        <div className={s.diffCard}>
            <button
                type="button"
                className={`${s.panelHead} ${s.rowBetween}`}
                style={{ width: "100%" }}
                onClick={onToggle}
            >
                <span className={s.rowLeft}>
                    {open ? <I.ChevronDownIcon size={12} /> : <I.ChevronRightIcon size={12} />}
                    <span className={s.title12}>{title}</span>
                </span>
                <Tag>{count}</Tag>
            </button>
            {open && <div className={s.diffCommitBar}>{children}</div>}
        </div>
    );
}

interface DiffViewState {
    readonly mode: "unified" | "split";
    readonly baseRef: string;
    readonly toRef?: string;
    readonly ignoreWs: boolean;
    readonly wrap: boolean;
    readonly stackedAction: StackedGitActionKind;
    readonly collapsed: Readonly<Record<string, boolean>>;
    readonly expandedFull: Readonly<Record<string, boolean>>;
    readonly viewed: Readonly<Record<string, string>>;
    readonly busy?: string;
    readonly target?: CommentTarget;
    readonly editId?: string;
    readonly editBody: string;
    readonly sendToAgent: boolean;
    readonly sec: { readonly prs: boolean; readonly cp: boolean };
}

interface DiffExtrasState {
    readonly branches: readonly string[];
    readonly prs: readonly LinkedPr[];
    readonly prChecks: Readonly<Record<string, readonly PrCheckItem[]>>;
    readonly cps: readonly CheckpointInfo[];
    readonly prTitle: string;
    readonly prDraft: boolean;
    readonly prUrl: string;
    readonly cpNote: string;
}

const EMPTY_DIFF_COMMENTS: readonly DiffComment[] = [];

interface DiffFileActions {
    readonly toggleCollapse: (fileKey: string, nextCollapsed: boolean) => void;
    readonly toggleViewed: (filePath: string, fileKey: string, patchHash: string) => void;
    readonly expandFull: (fileKey: string) => void;
    readonly selectTarget: (target: CommentTarget) => void;
    readonly cancelTarget: () => void;
    readonly stageFile: (path: string, staged: boolean) => void;
    readonly discardFile: (path: string) => void;
    readonly stageHunk: (patch: string, unstage: boolean) => void;
    readonly discardHunk: (patch: string) => void;
    readonly toggleResolve: (c: DiffComment) => void;
    readonly startEdit: (id: string, body: string) => void;
    readonly changeEditBody: (body: string) => void;
    readonly cancelEdit: () => void;
    readonly saveEdit: (id: string) => void;
    readonly deleteComment: (id: string) => void;
    readonly changeDraft: (filePath: string, val: string) => void;
    readonly changeSendToAgent: (val: boolean) => void;
    readonly submitComment: (target: CommentTarget) => void;
}

interface DiffFileCardProps {
    readonly file: GitDiffFile;
    readonly fileKey: string;
    readonly patchHash: string;
    readonly fileCmts: readonly DiffComment[];
    readonly isViewed: boolean;
    readonly isCollapsed: boolean;
    readonly expandedFull: boolean;
    readonly mode: "unified" | "split";
    readonly wrap: boolean;
    readonly allowHunkActions: boolean;
    readonly busy?: string;
    readonly target?: CommentTarget;
    readonly commentDraft: string;
    readonly sendToAgent: boolean;
    readonly editId?: string;
    readonly editBody: string;
    readonly dragRef: MutableRefObject<DiffDragState | null>;
    readonly actions: DiffFileActions;
}

const DiffFileCard = memo(function DiffFileCard({
    file,
    fileKey,
    patchHash,
    fileCmts,
    isViewed,
    isCollapsed,
    expandedFull,
    mode,
    wrap,
    allowHunkActions,
    busy,
    target,
    commentDraft,
    sendToAgent,
    editId,
    editBody,
    dragRef,
    actions,
}: DiffFileCardProps) {
    const { t } = useI18n();
    const [statusCode, statusVariant] = DIFF_STATUS_BADGE[file.status] ?? ["M", "neutral"];
    const handleExpandFull = useCallback(() => actions.expandFull(fileKey), [actions, fileKey]);

    const renderComment = useCallback(
        (c: DiffComment) => (
            <div key={c.id} className={s.commentBox}>
                <div className={s.rowBetween}>
                    <div className={s.rowLeft}>
                        <Tag variant="blue" mono>
                            {t("Line {n}", { n: formatLineRangeLabel(c.lineStart, c.lineEnd) })}
                        </Tag>
                        {c.resolved && <Tag variant="emerald">{t("resolved")}</Tag>}
                    </div>
                    <div className={s.inlineActions}>
                        <IconBtn label={t("Resolve")} onClick={() => actions.toggleResolve(c)}>
                            <I.CheckIcon size={12} />
                        </IconBtn>
                        <IconBtn
                            label={t("Edit comment")}
                            onClick={() => actions.startEdit(c.id, c.body)}
                        >
                            <I.PencilIcon size={11} />
                        </IconBtn>
                        <ConfirmButton
                            iconOnly
                            icon={<I.TrashIcon size={11} />}
                            ariaLabel={t("Delete comment")}
                            onConfirm={() => actions.deleteComment(c.id)}
                        />
                    </div>
                </div>
                {c.excerpt && <pre className={s.commentExcerpt}>{c.excerpt}</pre>}
                {editId === c.id ? (
                    <div className={s.colGap4}>
                        <Textarea
                            value={editBody}
                            onChange={(e) => actions.changeEditBody(e.target.value)}
                        />
                        <div className={s.inlineActions}>
                            <Btn size="xs" variant="ghost" onClick={actions.cancelEdit}>
                                {t("Cancel")}
                            </Btn>
                            <Btn size="xs" variant="primary" onClick={() => actions.saveEdit(c.id)}>
                                {t("Save")}
                            </Btn>
                        </div>
                    </div>
                ) : (
                    <div className={s.text115}>{c.body}</div>
                )}
            </div>
        ),
        [actions, editBody, editId, t],
    );

    const renderComposer = useCallback(
        (compTarget: CommentTarget) => {
            const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    actions.submitComment(compTarget);
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    actions.cancelTarget();
                }
            };
            return (
                <div className={s.commentBox} data-testid="diff-comment-composer">
                    <div className={s.metaLine}>
                        <span>{t("Review comment on")}</span>
                        <span className={s.mono}>{compTarget.filePath}</span>
                        <Tag variant="blue" mono>
                            {t("Line {n}", {
                                n: formatLineRangeLabel(compTarget.lineStart, compTarget.lineEnd),
                            })}
                        </Tag>
                        <span className={s.muted105}>
                            {t("Shift+click or drag lines for range")}
                        </span>
                    </div>
                    {compTarget.excerpt && (
                        <pre className={s.commentExcerpt}>{compTarget.excerpt}</pre>
                    )}
                    <Textarea
                        autoFocus
                        value={commentDraft}
                        placeholder={t("Write review feedback... (⌘Enter to send, Esc to cancel)")}
                        onChange={(e) => actions.changeDraft(compTarget.filePath, e.target.value)}
                        onKeyDown={onKey}
                    />
                    <div className={s.commentFooter}>
                        <Switch
                            checked={sendToAgent}
                            onChange={actions.changeSendToAgent}
                            label={t("Also send to agent")}
                        />
                        <div className={s.inlineActions}>
                            <Btn size="xs" variant="ghost" onClick={actions.cancelTarget}>
                                {t("Cancel")}
                            </Btn>
                            <Btn
                                size="xs"
                                variant="primary"
                                disabled={!commentDraft.trim()}
                                onClick={() => actions.submitComment(compTarget)}
                            >
                                {t("Submit")}
                            </Btn>
                        </div>
                    </div>
                </div>
            );
        },
        [actions, commentDraft, sendToAgent, t],
    );

    return (
        <div className={s.diffCard}>
            <div className={`${s.diffFileHeader}${isCollapsed ? "" : ` ${s.diffFileHeaderOpen}`}`}>
                <button
                    type="button"
                    className={`${s.rowLeft} ${s.flex1}`}
                    onClick={() => actions.toggleCollapse(fileKey, !isCollapsed)}
                >
                    {isCollapsed ? (
                        <I.ChevronRightIcon size={12} />
                    ) : (
                        <I.ChevronDownIcon size={12} />
                    )}
                    <Tag variant={statusVariant} mono>
                        {statusCode}
                    </Tag>
                    <span className={s.diffFilePath} dir="ltr" title={file.path}>
                        {file.path}
                    </span>
                </button>
                <div className={s.inlineActions}>
                    {file.conflicted && <Tag variant="rose">{t("Conflict")}</Tag>}
                    {file.staged && <Tag variant="emerald">{t("Staged")}</Tag>}
                    {fileCmts.length > 0 && isCollapsed && (
                        <Tag variant="blue">{fileCmts.length}</Tag>
                    )}
                    <span className={s.diffStatAdd}>+{file.additions}</span>
                    <span className={s.diffStatDel}>-{file.deletions}</span>
                    <label
                        className={`${s.viewedToggle}${isViewed ? ` ${s.viewedToggleOn}` : ""}`}
                        title={t("Mark file as viewed")}
                    >
                        <input
                            type="checkbox"
                            checked={isViewed}
                            onChange={() => actions.toggleViewed(file.path, fileKey, patchHash)}
                        />
                        <span>{t("Viewed")}</span>
                    </label>
                    {allowHunkActions && (
                        <>
                            <Btn
                                size="xs"
                                variant="ghost"
                                onClick={() => actions.stageFile(file.path, file.staged)}
                            >
                                {t(file.staged ? "Unstage" : "Stage")}
                            </Btn>
                            <ConfirmButton
                                size="xs"
                                variant="ghost"
                                label={t("Discard")}
                                confirmLabel={t("Confirm discard?")}
                                onConfirm={() => actions.discardFile(file.path)}
                            />
                        </>
                    )}
                    <CopyButton iconOnly text={file.path} ariaLabel={t("Copy file path")} />
                </div>
            </div>
            {!isCollapsed && (
                <DiffFileBody
                    file={file}
                    fileCmts={fileCmts}
                    mode={mode}
                    wrap={wrap}
                    allowHunkActions={allowHunkActions}
                    busy={busy}
                    expandedFull={expandedFull}
                    target={target}
                    dragRef={dragRef}
                    onExpandFull={handleExpandFull}
                    onSelectTarget={actions.selectTarget}
                    onStageHunk={actions.stageHunk}
                    onDiscardHunk={actions.discardHunk}
                    renderComment={renderComment}
                    renderComposer={renderComposer}
                />
            )}
        </div>
    );
});

const INIT_EXTRAS: DiffExtrasState = {
    branches: [],
    prs: [],
    prChecks: {},
    cps: [],
    prTitle: "",
    prDraft: false,
    prUrl: "",
    cpNote: "",
};

/** Full Git Diff, Stage/Commit/Push, Branch Switcher, Inline Review Comments, PRs & Checkpoints panel. */
export const DiffPanel = memo(function DiffPanel({
    sessionId,
    threadId,
    visible = true,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible?: boolean;
}) {
    const { client } = useHarnessClient();
    const { tid, diffUi, diffLayout, diffIgnoreWs, wordWrap } = useHarnessSelector((st) => {
        const sess = st.server.sessions[sessionId];
        return {
            tid: threadId ?? sess?.activeThreadId,
            diffUi: selectSessionWorkspace(st, sessionId).diff,
            diffLayout: st.server.settings.diffLayout,
            diffIgnoreWs: st.server.settings.diffIgnoreWhitespace,
            wordWrap: st.server.settings.wordWrap,
        };
    }, shallowEqual);
    const { t } = useI18n();
    const runAction = useRunAction();

    const [view, setView] = useState<DiffViewState>(() => ({
        mode: diffLayout === "split" ? "split" : "unified",
        baseRef: "",
        ignoreWs: Boolean(diffIgnoreWs),
        wrap: wordWrap !== false,
        stackedAction: "commit",
        collapsed: {},
        expandedFull: {},
        viewed: loadViewedMap(sessionId),
        editBody: "",
        sendToAgent: true,
        sec: { prs: false, cp: false },
    }));
    const [ex, setEx] = useState<DiffExtrasState>(INIT_EXTRAS);
    const dragRef = useRef<DiffDragState | null>(null);
    const refreshSeqRef = useRef(0);

    const pView = useCallback((p: Partial<DiffViewState>) => setView((v) => ({ ...v, ...p })), []);
    const pEx = useCallback((p: Partial<DiffExtrasState>) => setEx((x) => ({ ...x, ...p })), []);
    const pDiff = useCallback(
        (diff: Partial<typeof diffUi>) => client.patchWorkspaceState(sessionId, { diff }),
        [client, sessionId],
    );
    const flipSec = (k: keyof DiffViewState["sec"]) =>
        setView((v) => ({ ...v, sec: { ...v.sec, [k]: !v.sec[k] } }));

    useEffect(() => {
        setEx(INIT_EXTRAS);
        pView({ viewed: loadViewedMap(sessionId), target: undefined });
    }, [pView, sessionId]);

    useEffect(() => {
        const stopDrag = () => {
            dragRef.current = null;
        };
        window.addEventListener("mouseup", stopDrag);
        window.addEventListener("blur", stopDrag);
        return () => {
            window.removeEventListener("mouseup", stopDrag);
            window.removeEventListener("blur", stopDrag);
        };
    }, []);

    const tgt = useMemo(() => ({ sessionId, ...(tid ? { threadId: tid } : {}) }), [sessionId, tid]);

    const refresh = useCallback(async () => {
        const seq = ++refreshSeqRef.current;
        pView({ busy: "loading" });
        try {
            const isCpBase = isCheckpointRef(view.baseRef);
            const wsOpt = view.ignoreWs ? { ignoreWhitespace: true } : {};
            const diffReq = {
                ...tgt,
                ...wsOpt,
                ...(view.baseRef && !isCpBase ? { baseRef: view.baseRef } : {}),
            };
            const diffPromise = isCpBase
                ? client.workspace
                      .diffCheckpoints({
                          ...tgt,
                          fromRef: view.baseRef,
                          ...(view.toRef ? { toRef: view.toRef } : {}),
                          ...wsOpt,
                      })
                      .catch(() => [] as GitDiffFile[])
                : client.workspace
                      .gitDiff(view.baseRef ? diffReq : { ...diffReq, mode: "working" })
                      .catch(() => [] as GitDiffFile[]);
            const [status, rawFiles, comments, branches, prs, cps] = await Promise.all([
                client.workspace.gitStatus(tgt).catch(() => undefined),
                diffPromise,
                client.review.listComments({ sessionId }).catch(() => [] as DiffComment[]),
                client.workspace.gitBranches(tgt).catch(() => [] as string[]),
                client.review.listPrs({ sessionId }).catch(() => [] as LinkedPr[]),
                client.workspace.listCheckpoints({ sessionId }).catch(() => [] as CheckpointInfo[]),
            ]);
            if (seq !== refreshSeqRef.current) return;
            const files: GitDiffFile[] = [...rawFiles];
            if (!view.baseRef && status?.isRepo) {
                const seen = new Set(files.map((f) => `${f.path}:${f.staged ? "s" : "u"}`));
                if (status.files.some((f) => f.staged) && !files.some((f) => f.staged)) {
                    const stagedFiles = await client.workspace
                        .gitDiff({ ...diffReq, staged: true })
                        .catch(() => [] as GitDiffFile[]);
                    if (seq !== refreshSeqRef.current) return;
                    for (const sf of stagedFiles) {
                        const k = `${sf.path}:s`;
                        if (!seen.has(k)) {
                            seen.add(k);
                            files.push(sf.staged ? sf : { ...sf, staged: true });
                        }
                    }
                }
                const conflictedSet = new Set(
                    status.files.filter((f) => f.conflicted).map((f) => f.path),
                );
                for (let i = 0; i < files.length; i += 1) {
                    if (conflictedSet.has(files[i]!.path) && !files[i]!.conflicted) {
                        files[i] = { ...files[i]!, conflicted: true };
                    }
                }
                for (const sf of status.files) {
                    if ((sf.status === "untracked" || sf.conflicted) && !seen.has(`${sf.path}:u`)) {
                        seen.add(`${sf.path}:u`);
                        files.push({ ...sf, staged: false });
                    }
                }
                files.sort(
                    (a, b) =>
                        Number(Boolean(b.conflicted)) - Number(Boolean(a.conflicted)) ||
                        Number(Boolean(b.staged)) - Number(Boolean(a.staged)) ||
                        a.path.localeCompare(b.path),
                );
            }
            pDiff({ ...(status ? { status } : {}), files, comments });
            pEx({ branches, prs, cps });
        } finally {
            if (seq === refreshSeqRef.current) {
                setView((v) => (v.busy === "loading" ? { ...v, busy: undefined } : v));
            }
        }
    }, [client, pDiff, pEx, pView, sessionId, tgt, view.baseRef, view.ignoreWs, view.toRef]);

    useEffect(() => {
        if (visible) void refresh();
    }, [visible, refresh]);

    // Auto-fetch CI checks for open PRs when the Pull Requests section is expanded.
    useEffect(() => {
        if (!visible || !view.sec.prs || !ex.prs.length) return;
        const missing = ex.prs.filter((pr) => pr.state === "open" && !ex.prChecks[pr.id]);
        if (!missing.length) return;
        let cancelled = false;
        void Promise.all(
            missing.map(async (pr) => {
                const res = await client.workspace
                    .getPrChecks({ ...tgt, prRef: pr.number ?? pr.url })
                    .catch(() => undefined);
                return res ? ([pr.id, res.checks] as const) : undefined;
            }),
        ).then((pairs) => {
            if (cancelled) return;
            const patch: Record<string, readonly PrCheckItem[]> = {};
            for (const pair of pairs) if (pair) patch[pair[0]] = pair[1];
            if (Object.keys(patch).length > 0) {
                setEx((x) => ({ ...x, prChecks: { ...x.prChecks, ...patch } }));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, ex.prChecks, ex.prs, tgt, view.sec.prs, visible]);

    const { status, files, comments } = diffUi;
    const latestRef = useRef({
        comments,
        commentDraftByFile: diffUi.commentDraftByFile,
        view,
        tgt,
    });
    latestRef.current = {
        comments,
        commentDraftByFile: diffUi.commentDraftByFile,
        view,
        tgt,
    };

    const commentsByFile = useMemo(() => {
        const map = new Map<string, DiffComment[]>();
        for (const c of comments) {
            let list = map.get(c.filePath);
            if (!list) {
                list = [];
                map.set(c.filePath, list);
            }
            list.push(c);
        }
        return map;
    }, [comments]);

    const patchHashes = useMemo(() => files.map((f) => computeFilePatchHash(f)), [files]);

    const busy = useCallback(
        async <T,>(tag: string, fn: () => Promise<T>, msg?: string) => {
            pView({ busy: tag });
            try {
                return await runAction(fn, msg);
            } finally {
                setView((v) => (v.busy === tag ? { ...v, busy: undefined } : v));
            }
        },
        [pView, runAction],
    );

    const stagedCount = files.filter((f) => f.staged).length;
    const openComments = comments.filter((c) => !c.resolved);
    const conflictedPaths = useMemo(() => {
        const set = new Set<string>();
        for (const f of status?.files ?? []) if (f.conflicted) set.add(f.path);
        for (const f of files) if (f.conflicted) set.add(f.path);
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [files, status?.files]);

    const branchOpts = useMemo<readonly SelectMenuOption[]>(() => {
        const set = new Set(ex.branches);
        if (status?.branch) set.add(status.branch);
        return Array.from(set)
            .sort((a, b) => a.localeCompare(b))
            .map((b) => ({
                value: b,
                label: b,
                ...(b === status?.branch ? { description: t("current branch") } : {}),
            }));
    }, [ex.branches, status?.branch, t]);

    const cpOpts = useMemo<readonly SelectMenuOption[]>(
        () =>
            ex.cps.map((cp, idx) => {
                const label =
                    cp.message ||
                    (cp.turnId
                        ? t("Turn {id}", { id: cp.turnId.slice(0, 8) })
                        : cp.ref.split("/").pop() || cp.ref);
                const when = formatRelativeTime(cp.createdAt);
                return {
                    value: cp.ref,
                    label: `${t("Checkpoint")}: ${label}`,
                    description: when
                        ? `${when}${idx === 0 ? ` · ${t("latest")}` : ""}`
                        : t("Checkpoint"),
                };
            }),
        [ex.cps, t],
    );

    const baseOpts = useMemo<readonly SelectMenuOption[]>(
        () => [
            {
                value: "",
                label: t("Working tree (HEAD)"),
                description: t("Uncommitted local changes"),
            },
            ...cpOpts,
            ...branchOpts,
        ],
        [branchOpts, cpOpts, t],
    );

    const selectedCpIdx = isCheckpointRef(view.baseRef)
        ? ex.cps.findIndex((cp) => cp.ref === view.baseRef)
        : -1;
    const nextNewerCp = selectedCpIdx > 0 ? ex.cps[selectedCpIdx - 1] : undefined;

    const runRefresh = useCallback(
        async (
            tag: string,
            fn: () => Promise<{ readonly ok?: boolean; readonly restored?: boolean }>,
            msg?: string,
        ) => {
            const res = await busy(tag, fn, msg);
            if (res?.ok || res?.restored) void refresh();
        },
        [busy, refresh],
    );
    const stage = useCallback(
        (paths?: readonly string[]) =>
            runRefresh(
                "st",
                () =>
                    client.workspace.gitStage({
                        ...latestRef.current.tgt,
                        ...(paths ? { paths } : {}),
                    }),
                paths ? undefined : t("Staged all changes."),
            ),
        [client.workspace, runRefresh, t],
    );
    const unstage = useCallback(
        (paths?: readonly string[]) =>
            runRefresh(
                "st",
                () =>
                    client.workspace.gitUnstage({
                        ...latestRef.current.tgt,
                        ...(paths ? { paths } : {}),
                    }),
                paths ? undefined : t("Unstaged all changes."),
            ),
        [client.workspace, runRefresh, t],
    );
    const genMsg = async () => {
        const res = await busy("gen", () =>
            client.workspace.generateCommitMessage({ ...tgt, staged: stagedCount > 0 }),
        );
        if (res?.message) pDiff({ commitMsg: res.message });
    };
    const runStacked = async () => {
        const message = diffUi.commitMsg.trim();
        const action = view.stackedAction;
        const toastMsg = t(
            action === "commit_push_pr"
                ? "Committed, pushed, and created PR."
                : action === "commit_push"
                  ? "Committed and pushed changes."
                  : "Changes committed.",
        );
        const res = await busy(
            "cm",
            () =>
                client.workspace.runStackedGitAction({
                    ...tgt,
                    action,
                    ...(message ? { message } : {}),
                    ...(stagedCount === 0 && files.length > 0 ? { stageAll: true } : {}),
                }),
            toastMsg,
        );
        if (res?.commitSha) {
            pDiff({ commitMsg: "" });
            if (res.pr) {
                setEx((x) => ({
                    ...x,
                    prs: [res.pr!, ...x.prs.filter((p) => p.id !== res.pr!.id)],
                    ...(res.pr!.checks
                        ? { prChecks: { ...x.prChecks, [res.pr!.id]: res.pr!.checks } }
                        : {}),
                }));
                setView((v) => ({ ...v, sec: { ...v.sec, prs: true } }));
            }
            void refresh();
        }
    };

    const sendReview = async () => {
        if (!tid || !openComments.length) return;
        const prompt = formatReviewCommentsPrompt(openComments);
        await busy(
            "rev",
            () => client.threads.send({ threadId: tid, prompt }),
            t("Sent review comments to agent"),
        );
    };

    const linkPr = async () => {
        const url = ex.prUrl.trim();
        const pr = url
            ? await busy("pr", () => client.review.linkPr({ sessionId, url }), t("PR linked"))
            : undefined;
        if (pr) pEx({ prUrl: "", prs: [...ex.prs, pr] });
    };
    const createPr = async () => {
        const title = ex.prTitle.trim();
        const pr = title
            ? await busy(
                  "pr",
                  () =>
                      client.workspace.createPr({
                          sessionId,
                          title,
                          ...(ex.prDraft ? { draft: true } : {}),
                      }),
                  t("Pull request created."),
              )
            : undefined;
        if (pr) pEx({ prTitle: "", prDraft: false, prs: [pr, ...ex.prs] });
    };
    const refreshPr = async (pr: LinkedPr) => {
        const upd = await busy(
            "pr",
            () => client.workspace.getPrStatus({ sessionId, prRef: pr.number ?? pr.url }),
            t("PR status refreshed"),
        );
        if (upd) {
            setEx((x) => ({
                ...x,
                prs: x.prs.map((p) => (p.id === pr.id ? upd : p)),
                ...(upd.checks ? { prChecks: { ...x.prChecks, [pr.id]: upd.checks } } : {}),
            }));
        }
    };
    const fixFailedCi = async (pr: LinkedPr, failedChecks: readonly PrCheckItem[]) => {
        if (!tid) return;
        const runId = failedChecks.find((c) => c.runId)?.runId;
        await busy(
            `ci:${pr.id}`,
            async () => {
                const logRes = await client.workspace.getFailedCheckLogs({
                    ...tgt,
                    ...(runId ? { runId } : {}),
                    ...(pr.number ? { prNumber: pr.number } : {}),
                });
                const prompt = formatFailedCiFixPrompt(
                    pr,
                    failedChecks,
                    logRes.runId,
                    logRes.logs,
                    logRes.truncated,
                );
                await client.threads.send({ threadId: tid, prompt });
            },
            t("Sent failed CI log to agent."),
        );
    };
    const unlinkPr = async (prId: string) => {
        if ((await busy("pr", () => client.review.unlinkPr({ prId }), t("PR unlinked")))?.deleted)
            pEx({ prs: ex.prs.filter((x) => x.id !== prId) });
    };
    const createCp = async () => {
        const message = ex.cpNote.trim();
        const cp = await busy(
            "cp",
            () => client.workspace.createCheckpoint({ sessionId, ...(message ? { message } : {}) }),
            t("Checkpoint created"),
        );
        if (cp) pEx({ cpNote: "", cps: [cp, ...ex.cps] });
    };

    const fileActions = useMemo<DiffFileActions>(
        () => ({
            toggleCollapse: (fileKey, nextCollapsed) =>
                setView((v) => ({ ...v, collapsed: { ...v.collapsed, [fileKey]: nextCollapsed } })),
            toggleViewed: (filePath, fileKey, patchHash) =>
                setView((v) => {
                    const currentlyViewed = v.viewed[filePath] === patchHash;
                    const nextViewed = { ...v.viewed };
                    if (currentlyViewed) delete nextViewed[filePath];
                    else nextViewed[filePath] = patchHash;
                    saveViewedMap(sessionId, nextViewed);
                    return {
                        ...v,
                        viewed: nextViewed,
                        collapsed: { ...v.collapsed, [fileKey]: !currentlyViewed },
                    };
                }),
            expandFull: (fileKey) =>
                setView((v) => ({ ...v, expandedFull: { ...v.expandedFull, [fileKey]: true } })),
            selectTarget: (next) =>
                setView((v) =>
                    v.target?.filePath === next.filePath &&
                    v.target.side === next.side &&
                    v.target.lineStart === next.lineStart &&
                    v.target.lineEnd === next.lineEnd &&
                    v.target.anchorLine === next.anchorLine
                        ? v
                        : { ...v, target: next },
                ),
            cancelTarget: () => pView({ target: undefined }),
            stageFile: (path, staged) => void (staged ? unstage([path]) : stage([path])),
            discardFile: (path) =>
                void runRefresh(
                    "dc",
                    () => client.workspace.gitDiscard({ ...latestRef.current.tgt, paths: [path] }),
                    t("Discarded changes."),
                ),
            stageHunk: (patch, isUnstage) =>
                void runRefresh(
                    "hk",
                    () =>
                        client.workspace.gitStageHunk({
                            ...latestRef.current.tgt,
                            patch,
                            ...(isUnstage ? { unstage: true } : {}),
                        }),
                    t(isUnstage ? "Hunk unstaged." : "Hunk staged."),
                ),
            discardHunk: (patch) =>
                void runRefresh(
                    "hk",
                    () => client.workspace.gitDiscardHunk({ ...latestRef.current.tgt, patch }),
                    t("Hunk discarded."),
                ),
            toggleResolve: (c) =>
                void runAction(() =>
                    client.review.updateComment({ commentId: c.id, resolved: !c.resolved }),
                ).then((upd) => {
                    if (upd)
                        pDiff({
                            comments: latestRef.current.comments.map((x) =>
                                x.id === c.id ? upd : x,
                            ),
                        });
                }),
            startEdit: (id, body) => pView({ editId: id, editBody: body }),
            changeEditBody: (editBody) => pView({ editBody }),
            cancelEdit: () => pView({ editId: undefined, editBody: "" }),
            saveEdit: (commentId) => {
                const body = latestRef.current.view.editBody.trim();
                if (!body) return;
                void runAction(() => client.review.updateComment({ commentId, body })).then(
                    (upd) => {
                        if (upd) {
                            pDiff({
                                comments: latestRef.current.comments.map((c) =>
                                    c.id === commentId ? upd : c,
                                ),
                            });
                            pView({ editId: undefined, editBody: "" });
                        }
                    },
                );
            },
            deleteComment: (commentId) =>
                void runAction(() => client.review.deleteComment({ commentId })).then((res) => {
                    if (res?.deleted)
                        pDiff({
                            comments: latestRef.current.comments.filter((c) => c.id !== commentId),
                        });
                }),
            changeDraft: (filePath, val) =>
                pDiff({
                    commentDraftByFile: {
                        ...latestRef.current.commentDraftByFile,
                        [filePath]: val,
                    },
                }),
            changeSendToAgent: (sendToAgent) => pView({ sendToAgent }),
            submitComment: (target) => {
                const { commentDraftByFile, view: curView } = latestRef.current;
                const body = (commentDraftByFile[target.filePath] ?? "").trim();
                if (!body) return;
                const msg = curView.sendToAgent ? t("Sent review comments to agent") : undefined;
                void busy(
                    "cmt",
                    () =>
                        client.review.addComment({
                            sessionId,
                            filePath: target.filePath,
                            lineStart: target.lineStart,
                            ...(target.lineEnd > target.lineStart
                                ? { lineEnd: target.lineEnd }
                                : {}),
                            side: target.side,
                            ...(target.excerpt ? { excerpt: target.excerpt } : {}),
                            body,
                            sendToAgent: curView.sendToAgent,
                        }),
                    msg,
                ).then((created) => {
                    if (created) {
                        pDiff({
                            comments: [...latestRef.current.comments, created],
                            commentDraftByFile: {
                                ...latestRef.current.commentDraftByFile,
                                [target.filePath]: "",
                            },
                        });
                        pView({ target: undefined });
                    }
                });
            },
        }),
        [
            busy,
            client.review,
            client.workspace,
            pDiff,
            pView,
            runAction,
            runRefresh,
            sessionId,
            stage,
            t,
            unstage,
        ],
    );

    const renderFile = (file: GitDiffFile, fileIdx: number) => {
        const fileKey = `${file.path}:${file.staged ? "s" : "u"}`;
        const patchHash = patchHashes[fileIdx] ?? computeFilePatchHash(file);
        const isViewed = view.viewed[file.path] === patchHash;
        const isCollapsed =
            view.collapsed[fileKey] ?? (isViewed || (files.length > 3 && fileIdx > 0));
        const fileCmts = commentsByFile.get(file.path) ?? EMPTY_DIFF_COMMENTS;
        const fileTarget = view.target?.filePath === file.path ? view.target : undefined;
        const activeEditId =
            view.editId && fileCmts.some((c) => c.id === view.editId) ? view.editId : undefined;

        return (
            <DiffFileCard
                key={fileKey}
                file={file}
                fileKey={fileKey}
                patchHash={patchHash}
                fileCmts={fileCmts}
                isViewed={isViewed}
                isCollapsed={isCollapsed}
                expandedFull={Boolean(view.expandedFull[fileKey])}
                mode={view.mode}
                wrap={view.wrap}
                allowHunkActions={!view.baseRef}
                busy={view.busy}
                target={fileTarget}
                commentDraft={fileTarget ? (diffUi.commentDraftByFile[file.path] ?? "") : ""}
                sendToAgent={fileTarget ? view.sendToAgent : false}
                editId={activeEditId}
                editBody={activeEditId ? view.editBody : ""}
                dragRef={dragRef}
                actions={fileActions}
            />
        );
    };

    const setAllCol = (col: boolean) =>
        pView({
            collapsed: Object.fromEntries(
                files.map((f) => [`${f.path}:${f.staged ? "s" : "u"}`, col]),
            ),
        });
    const modeOpts = [
        { value: "unified" as const, label: t("Unified") },
        { value: "split" as const, label: t("Split") },
    ];
    const branchTrig = (
        <span className="h-select-val">
            <I.GitBranchIcon size={12} />
            <span className="h-ellipsis h-mono">{status?.branch ?? "HEAD"}</span>
        </span>
    );

    return (
        <section className={s.flexColFill} data-testid="sheet-diff-panel">
            <div className={s.diffTabs}>
                <div className={s.rowLeft}>
                    <SegmentedControl
                        value={view.mode}
                        ariaLabel={t("Diff view mode")}
                        options={modeOpts}
                        onChange={(mode) => {
                            pView({ mode });
                            if (mode === "split") client.setSheetState(sessionId, { wide: true });
                        }}
                    />
                    {status?.isRepo && branchOpts.length > 0 && (
                        <SelectMenu
                            value={status.branch ?? ""}
                            options={branchOpts}
                            ariaLabel={t("Switch git branch")}
                            searchPlaceholder={t("Filter branches...")}
                            searchable
                            triggerContent={branchTrig}
                            onChange={(branch) => {
                                if (branch && branch !== status?.branch) {
                                    void runRefresh("br", () =>
                                        client.workspace.gitSwitchBranch({ ...tgt, branch }),
                                    );
                                }
                            }}
                        />
                    )}
                </div>
                <div className={s.inlineActions}>
                    <Btn
                        size="xs"
                        variant={view.ignoreWs ? "primary" : "ghost"}
                        onClick={() => pView({ ignoreWs: !view.ignoreWs })}
                    >
                        {t("Ignore WS")}
                    </Btn>
                    <IconBtn
                        label={t("Toggle word wrap")}
                        variant={view.wrap ? "secondary" : "ghost"}
                        onClick={() => pView({ wrap: !view.wrap })}
                    >
                        <I.WrapTextIcon size={12} />
                    </IconBtn>
                    {files.length > 0 && (
                        <>
                            <Btn size="xs" variant="ghost" onClick={() => setAllCol(false)}>
                                {t("Expand All")}
                            </Btn>
                            <Btn size="xs" variant="ghost" onClick={() => setAllCol(true)}>
                                {t("Collapse All")}
                            </Btn>
                        </>
                    )}
                    <IconBtn label={t("Refresh diff")} onClick={() => void refresh()}>
                        <I.RefreshIcon size={12} />
                    </IconBtn>
                </div>
            </div>

            <div className={s.toolbar}>
                <span className={s.muted11}>{t("Base")}</span>
                <SelectMenu
                    value={view.baseRef}
                    options={baseOpts}
                    ariaLabel={t("Compare diff against branch")}
                    searchPlaceholder={t("Filter branches & checkpoints...")}
                    searchable
                    onChange={(baseRef) => pView({ baseRef, toRef: undefined })}
                />
                {nextNewerCp && (
                    <Btn
                        size="xs"
                        variant={view.toRef ? "primary" : "ghost"}
                        onClick={() => pView({ toRef: view.toRef ? undefined : nextNewerCp.ref })}
                    >
                        {t(view.toRef ? "Turn only" : "Since checkpoint")}
                    </Btn>
                )}
                {status?.isRepo && !view.baseRef && (
                    <>
                        <Tag variant="neutral">
                            {t("{staged}/{total} staged", {
                                staged: stagedCount,
                                total: files.length,
                            })}
                        </Tag>
                        {files.length > 0 && (
                            <>
                                <Btn
                                    size="xs"
                                    variant="secondary"
                                    disabled={Boolean(view.busy)}
                                    onClick={() => void stage()}
                                >
                                    {t("Stage All")}
                                </Btn>
                                {stagedCount > 0 && (
                                    <Btn
                                        size="xs"
                                        variant="ghost"
                                        disabled={Boolean(view.busy)}
                                        onClick={() => void unstage()}
                                    >
                                        {t("Unstage all")}
                                    </Btn>
                                )}
                            </>
                        )}
                    </>
                )}
                {openComments.length > 0 && tid && (
                    <Btn
                        size="xs"
                        variant="primary"
                        icon={<I.MessageSquareIcon size={11} />}
                        onClick={() => void sendReview()}
                    >
                        {t("Send Review ({count})", { count: openComments.length })}
                    </Btn>
                )}
            </div>

            {status?.isRepo && !view.baseRef && (
                <div className={s.diffCommitBar}>
                    <div className={s.rowGap6}>
                        <Input
                            size="sm"
                            className={s.flex1}
                            value={diffUi.commitMsg}
                            aria-label={t("Commit message")}
                            placeholder={t("Commit message...")}
                            onChange={(e) => pDiff({ commitMsg: e.target.value })}
                        />
                        <Btn
                            size="xs"
                            variant="secondary"
                            icon={<I.SparklesIcon size={11} />}
                            disabled={Boolean(view.busy) || !files.length}
                            onClick={() => void genMsg()}
                        >
                            {t(view.busy === "gen" ? "Generating..." : "AI Commit Msg")}
                        </Btn>
                    </div>
                    <div className={s.rowBetween}>
                        <div className={s.metaLine}>
                            {status.ahead ? <Tag variant="blue">↑{status.ahead}</Tag> : null}
                            {status.behind ? <Tag variant="amber">↓{status.behind}</Tag> : null}
                        </div>
                        <StackedCommitControls
                            action={view.stackedAction}
                            onActionChange={(stackedAction) => pView({ stackedAction })}
                            busy={view.busy}
                            canCommit={Boolean(diffUi.commitMsg.trim()) || files.length > 0}
                            canPush={Boolean(status.isRepo)}
                            onRunStacked={() => void runStacked()}
                            onPush={() =>
                                void runRefresh(
                                    "ps",
                                    () => client.workspace.gitPush(tgt),
                                    t("Pushed changes to remote."),
                                )
                            }
                        />
                    </div>
                </div>
            )}

            <GitConflictBanner
                operation={status?.conflictOperation}
                conflictedPaths={conflictedPaths}
                canAskAgent={Boolean(tid)}
                busy={view.busy}
                onAskAgent={() => {
                    if (!tid) return;
                    const prompt = formatConflictResolvePrompt(
                        status?.conflictOperation,
                        conflictedPaths,
                    );
                    void busy(
                        "cf",
                        () => client.threads.send({ threadId: tid, prompt }),
                        t("Sent conflict resolution request to agent."),
                    );
                }}
                onContinue={() =>
                    void runRefresh(
                        "cf",
                        () => client.workspace.gitConflictAction({ ...tgt, action: "continue" }),
                        t("Continued git operation."),
                    )
                }
                onAbort={() =>
                    void runRefresh(
                        "cf",
                        () => client.workspace.gitConflictAction({ ...tgt, action: "abort" }),
                        t("Aborted git operation."),
                    )
                }
            />

            <div className={s.scrollArea}>
                {view.busy === "loading" && !files.length ? (
                    <div className={s.emptyPanelState}>
                        <span className={s.spinner} aria-hidden="true" /> {t("Loading...")}
                    </div>
                ) : status && !status.isRepo ? (
                    <div className={s.emptyPanelState}>{t("No git repo")}</div>
                ) : !files.length ? (
                    <div className={s.emptyPanelState}>
                        {view.baseRef
                            ? t("No differences against {ref}.", { ref: view.baseRef })
                            : t("No file changes yet.")}
                    </div>
                ) : (
                    files.map(renderFile)
                )}

                <DiffSection
                    title={t("Pull Requests")}
                    count={ex.prs.length}
                    open={view.sec.prs}
                    onToggle={() => flipSec("prs")}
                >
                    {ex.prs.map((pr) => (
                        <div key={pr.id} className={s.deviceRow}>
                            <div className={s.colFlex1}>
                                <a
                                    href={isSafeHttpUrl(pr.url) ? pr.url : undefined}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className={`${s.rowLeft} ${s.title12}`}
                                >
                                    <span className={s.ellipsis}>
                                        {pr.number ? `#${pr.number} ` : ""}
                                        {pr.title || pr.url}
                                    </span>
                                    <I.ArrowUpRightIcon size={11} />
                                </a>
                                <div className={s.metaLine}>
                                    <Tag
                                        variant={
                                            pr.state === "merged"
                                                ? "violet"
                                                : pr.state === "open"
                                                  ? "emerald"
                                                  : "neutral"
                                        }
                                    >
                                        {pr.state}
                                    </Tag>
                                    {pr.headBranch && (
                                        <span className={s.mono}>
                                            {pr.headBranch}
                                            {pr.baseBranch ? ` → ${pr.baseBranch}` : ""}
                                        </span>
                                    )}
                                </div>
                                <PrChecksBar
                                    checks={ex.prChecks[pr.id] ?? pr.checks ?? []}
                                    canAskAgent={Boolean(tid)}
                                    busy={view.busy === `ci:${pr.id}`}
                                    onFixFailed={(failed) => void fixFailedCi(pr, failed)}
                                />
                            </div>
                            <div className={s.inlineActions}>
                                <IconBtn label={t("Refresh")} onClick={() => void refreshPr(pr)}>
                                    <I.RefreshIcon size={11} />
                                </IconBtn>
                                <ConfirmButton
                                    iconOnly
                                    icon={<I.TrashIcon size={11} />}
                                    ariaLabel={t("Unlink PR")}
                                    onConfirm={() => void unlinkPr(pr.id)}
                                />
                            </div>
                        </div>
                    ))}
                    <div className={s.rowGap6}>
                        <Input
                            size="sm"
                            className={s.flex1}
                            value={ex.prUrl}
                            placeholder={t("Paste existing PR URL to link...")}
                            onChange={(e) => pEx({ prUrl: e.target.value })}
                        />
                        <Btn
                            size="xs"
                            variant="secondary"
                            icon={<I.LinkIcon size={11} />}
                            disabled={!ex.prUrl.trim() || Boolean(view.busy)}
                            onClick={() => void linkPr()}
                        >
                            {t("Link")}
                        </Btn>
                    </div>
                    <div className={s.rowGap6}>
                        <Input
                            size="sm"
                            className={s.flex1}
                            value={ex.prTitle}
                            placeholder={t("PR title...")}
                            onChange={(e) => pEx({ prTitle: e.target.value })}
                        />
                        <Switch
                            checked={ex.prDraft}
                            onChange={(prDraft) => pEx({ prDraft })}
                            label={t("Draft PR")}
                        />
                        <Btn
                            size="xs"
                            variant="primary"
                            disabled={!ex.prTitle.trim() || Boolean(view.busy)}
                            onClick={() => void createPr()}
                        >
                            {t(view.busy === "pr" ? "Creating PR..." : "Create PR")}
                        </Btn>
                    </div>
                </DiffSection>

                <DiffSection
                    title={t("Checkpoints")}
                    count={ex.cps.length}
                    open={view.sec.cp}
                    onToggle={() => flipSec("cp")}
                >
                    <div className={s.rowGap6}>
                        <Input
                            size="sm"
                            className={s.flex1}
                            value={ex.cpNote}
                            placeholder={t("Checkpoint note (optional)...")}
                            onChange={(e) => pEx({ cpNote: e.target.value })}
                        />
                        <Btn
                            size="xs"
                            variant="secondary"
                            icon={<I.PlusIcon size={11} />}
                            disabled={Boolean(view.busy)}
                            onClick={() => void createCp()}
                        >
                            {t("Create")}
                        </Btn>
                    </div>
                    {!ex.cps.length ? (
                        <div className={s.muted11}>{t("No checkpoints yet.")}</div>
                    ) : (
                        ex.cps.map((cp) => (
                            <div key={cp.ref} className={s.deviceRow}>
                                <div className={s.colFlex1}>
                                    <span className={`${s.title12} ${s.ellipsis}`}>
                                        {cp.message || cp.ref}
                                    </span>
                                    <span className={s.metaLine}>
                                        <span className={s.mono}>{cp.ref}</span>
                                        <span>{formatRelativeTime(cp.createdAt)}</span>
                                    </span>
                                </div>
                                <div className={s.inlineActions}>
                                    <Btn
                                        size="xs"
                                        variant={view.baseRef === cp.ref ? "primary" : "ghost"}
                                        onClick={() => pView({ baseRef: cp.ref, toRef: undefined })}
                                    >
                                        {t("Diff")}
                                    </Btn>
                                    <ConfirmButton
                                        size="xs"
                                        variant="secondary"
                                        icon={<I.RotateCcwIcon size={11} />}
                                        label={t("Restore")}
                                        confirmLabel={t("Confirm Restore")}
                                        onConfirm={() =>
                                            void runRefresh(
                                                "cp",
                                                () =>
                                                    client.workspace.restoreCheckpoint({
                                                        sessionId,
                                                        ref: cp.ref,
                                                    }),
                                                t("Restored checkpoint {ref}", { ref: cp.ref }),
                                            )
                                        }
                                    />
                                </div>
                            </div>
                        ))
                    )}
                </DiffSection>
            </div>
        </section>
    );
});
