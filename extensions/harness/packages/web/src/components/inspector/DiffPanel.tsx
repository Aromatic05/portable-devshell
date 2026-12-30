import { selectSessionWorkspace } from "@portable-devshell/harness-client-runtime";
import type {
    CheckpointInfo,
    DiffComment,
    GitDiffFile,
    LinkedPr,
    WorktreeInfo,
} from "@portable-devshell/harness-contracts";
import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import {
    buildSplitDiffRows,
    formatRelativeTime,
    parseUnifiedPatch,
    type ParsedDiffLine,
} from "../../lib/format.js";
import { highlightCodeHtml, sanitizeHtml } from "../../lib/markdown.js";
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

const MAX_INITIAL_DIFF_LINES = 400;

const DIFF_STATUS_BADGE: Readonly<Record<GitDiffFile["status"], readonly [string, BadgeVariant]>> =
    {
        added: ["A", "emerald"],
        untracked: ["U", "emerald"],
        modified: ["M", "amber"],
        deleted: ["D", "rose"],
        renamed: ["R", "blue"],
    };

const DIFF_EXT: Readonly<Record<string, string>> = Object.fromEntries(
    "ts,tsx:typescript|js,jsx:javascript|json:json|css:css|html,xml:xml|md:markdown|py:python|rs:rust|go:go|sh:bash|yml,yaml:yaml|toml:ini|sql:sql|c:c|cpp:cpp|java:java"
        .split("|")
        .flatMap((g) => {
            const [exts, lang] = g.split(":");
            return exts!.split(",").map((e) => [e, lang!]);
        }),
);

function detectDiffLang(path: string): string | undefined {
    const dot = path.lastIndexOf(".");
    return dot > 0 ? DIFF_EXT[path.slice(dot + 1).toLowerCase()] : undefined;
}

function diffLineHtml(line: ParsedDiffLine, lang?: string): string {
    const pfx =
        line.kind === "add" || line.kind === "del" || line.kind === "context"
            ? (line.content[0] ?? "")
            : "";
    return `${pfx}${highlightCodeHtml(pfx ? line.content.slice(1) : line.content, lang)}`;
}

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
    readonly ignoreWs: boolean;
    readonly wrap: boolean;
    readonly collapsed: Readonly<Record<string, boolean>>;
    readonly expandedFull: Readonly<Record<string, boolean>>;
    readonly busy?: string;
    readonly target?: {
        readonly filePath: string;
        readonly line: number;
        readonly side?: "old" | "new";
    };
    readonly editId?: string;
    readonly editBody: string;
    readonly sendToAgent: boolean;
    readonly sec: { readonly prs: boolean; readonly cp: boolean; readonly wt: boolean };
}

interface DiffExtrasState {
    readonly branches: readonly string[];
    readonly prs: readonly LinkedPr[];
    readonly cps: readonly CheckpointInfo[];
    readonly wts: readonly WorktreeInfo[];
    readonly prTitle: string;
    readonly prDraft: boolean;
    readonly prUrl: string;
    readonly cpNote: string;
    readonly wtBranch: string;
    readonly wtBase: string;
}

const INIT_EXTRAS: DiffExtrasState = {
    branches: [],
    prs: [],
    cps: [],
    wts: [],
    prTitle: "",
    prDraft: false,
    prUrl: "",
    cpNote: "",
    wtBranch: "",
    wtBase: "",
};

/** Full Git Diff, Stage/Commit/Push, Branch Switcher, Inline Review Comments, PRs, Checkpoints & Worktrees panel. */
export const DiffPanel = memo(function DiffPanel({
    sessionId,
    threadId,
    visible = true,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible?: boolean;
}) {
    const { client } = useHarness();
    const { proj, tid, diffUi, diffLayout, diffIgnoreWs, wordWrap } = useHarnessSelector(
        (st) => {
            const sess = st.server.sessions[sessionId];
            return {
                proj: sess ? st.server.projects[sess.projectId] : undefined,
                tid: threadId ?? sess?.activeThreadId,
                diffUi: selectSessionWorkspace(st, sessionId).diff,
                diffLayout: st.server.settings.diffLayout,
                diffIgnoreWs: st.server.settings.diffIgnoreWhitespace,
                wordWrap: st.server.settings.wordWrap,
            };
        },
        (a, b) =>
            a.proj === b.proj &&
            a.tid === b.tid &&
            a.diffUi === b.diffUi &&
            a.diffLayout === b.diffLayout &&
            a.diffIgnoreWs === b.diffIgnoreWs &&
            a.wordWrap === b.wordWrap,
    );
    const { t } = useI18n();
    const runAction = useRunAction();

    const [view, setView] = useState<DiffViewState>(() => ({
        mode: diffLayout === "split" ? "split" : "unified",
        baseRef: "",
        ignoreWs: Boolean(diffIgnoreWs),
        wrap: wordWrap !== false,
        collapsed: {},
        expandedFull: {},
        editBody: "",
        sendToAgent: true,
        sec: { prs: false, cp: false, wt: false },
    }));
    const [ex, setEx] = useState<DiffExtrasState>(INIT_EXTRAS);

    const pView = useCallback((p: Partial<DiffViewState>) => setView((v) => ({ ...v, ...p })), []);
    const pEx = useCallback((p: Partial<DiffExtrasState>) => setEx((x) => ({ ...x, ...p })), []);
    const pDiff = useCallback(
        (diff: Partial<typeof diffUi>) => client.patchWorkspaceState(sessionId, { diff }),
        [client, sessionId],
    );
    const flipSec = (k: keyof DiffViewState["sec"]) =>
        setView((v) => ({ ...v, sec: { ...v.sec, [k]: !v.sec[k] } }));

    const tgt = useMemo(() => ({ sessionId, ...(tid ? { threadId: tid } : {}) }), [sessionId, tid]);

    const refresh = useCallback(async () => {
        pView({ busy: "loading" });
        try {
            const diffReq = {
                ...tgt,
                ...(view.baseRef ? { baseRef: view.baseRef } : {}),
                ...(view.ignoreWs ? { ignoreWhitespace: true } : {}),
            };
            const [status, files, comments, branches, prs, cps, wts] = await Promise.all([
                client.workspace.gitStatus(tgt).catch(() => undefined),
                client.workspace.gitDiff(diffReq).catch(() => [] as GitDiffFile[]),
                client.review.listComments({ sessionId }).catch(() => [] as DiffComment[]),
                client.workspace.gitBranches(tgt).catch(() => [] as string[]),
                client.review.listPrs({ sessionId }).catch(() => [] as LinkedPr[]),
                client.workspace.listCheckpoints({ sessionId }).catch(() => [] as CheckpointInfo[]),
                proj
                    ? client.workspace
                          .listWorktrees({ projectId: proj.id })
                          .catch(() => [] as WorktreeInfo[])
                    : Promise.resolve([] as WorktreeInfo[]),
            ]);
            pDiff({ ...(status ? { status } : {}), files, comments });
            pEx({ branches, prs, cps, wts });
        } finally {
            setView((v) => (v.busy === "loading" ? { ...v, busy: undefined } : v));
        }
    }, [client, pDiff, pEx, pView, proj, sessionId, tgt, view.baseRef, view.ignoreWs]);

    useEffect(() => {
        if (visible) void refresh();
    }, [visible, refresh]);

    const busy = async <T,>(tag: string, fn: () => Promise<T>, msg?: string) => {
        pView({ busy: tag });
        try {
            return await runAction(fn, msg);
        } finally {
            setView((v) => (v.busy === tag ? { ...v, busy: undefined } : v));
        }
    };

    const { status, files, comments } = diffUi;
    const stagedCount = files.filter((f) => f.staged).length;
    const openComments = comments.filter((c) => !c.resolved);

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

    const baseOpts = useMemo<readonly SelectMenuOption[]>(
        () => [
            {
                value: "",
                label: t("Working tree (HEAD)"),
                description: t("Uncommitted local changes"),
            },
            ...branchOpts,
        ],
        [branchOpts, t],
    );

    const switchBranch = async (branch: string) => {
        if (
            branch &&
            branch !== status?.branch &&
            (await busy("br", () => client.workspace.gitSwitchBranch({ ...tgt, branch })))?.ok
        )
            void refresh();
    };
    const stage = async (paths?: readonly string[]) => {
        const msg = paths ? undefined : t("Staged all changes.");
        if (
            (
                await busy(
                    "st",
                    () => client.workspace.gitStage({ ...tgt, ...(paths ? { paths } : {}) }),
                    msg,
                )
            )?.ok
        )
            void refresh();
    };
    const unstage = async (paths?: readonly string[]) => {
        const msg = paths ? undefined : t("Unstaged all changes.");
        if (
            (
                await busy(
                    "st",
                    () => client.workspace.gitUnstage({ ...tgt, ...(paths ? { paths } : {}) }),
                    msg,
                )
            )?.ok
        )
            void refresh();
    };
    const discard = async (path: string) => {
        if (
            (
                await busy(
                    "dc",
                    () => client.workspace.gitDiscard({ ...tgt, paths: [path] }),
                    t("Discarded changes."),
                )
            )?.ok
        )
            void refresh();
    };
    const genMsg = async () => {
        const res = await busy("gen", () =>
            client.workspace.generateCommitMessage({ ...tgt, staged: stagedCount > 0 }),
        );
        if (res?.message) pDiff({ commitMsg: res.message });
    };
    const commit = async () => {
        const message = diffUi.commitMsg.trim();
        if (!message) return;
        if (
            (
                await busy(
                    "cm",
                    () => client.workspace.gitCommit({ ...tgt, message }),
                    t("Changes committed."),
                )
            )?.sha
        ) {
            pDiff({ commitMsg: "" });
            void refresh();
        }
    };
    const push = async () => {
        if (
            (await busy("ps", () => client.workspace.gitPush(tgt), t("Pushed changes to remote.")))
                ?.ok
        )
            void refresh();
    };

    const addComment = async (filePath: string, line: number, side?: "old" | "new") => {
        const body = (diffUi.commentDraftByFile[filePath] ?? "").trim();
        if (!body) return;
        const msg = view.sendToAgent ? t("Sent review comments to agent") : undefined;
        const created = await busy(
            "cmt",
            () =>
                client.review.addComment({
                    sessionId,
                    filePath,
                    lineStart: line,
                    ...(side ? { side } : {}),
                    body,
                    sendToAgent: view.sendToAgent,
                }),
            msg,
        );
        if (created) {
            pDiff({
                comments: [...comments, created],
                commentDraftByFile: { ...diffUi.commentDraftByFile, [filePath]: "" },
            });
            pView({ target: undefined });
        }
    };
    const saveEdit = async (commentId: string) => {
        const body = view.editBody.trim();
        const upd = body
            ? await runAction(() => client.review.updateComment({ commentId, body }))
            : undefined;
        if (upd) {
            pDiff({ comments: comments.map((c) => (c.id === commentId ? upd : c)) });
            pView({ editId: undefined, editBody: "" });
        }
    };
    const toggleResolve = async (c: DiffComment) => {
        const upd = await runAction(() =>
            client.review.resolveComment({ commentId: c.id, resolved: !c.resolved }),
        );
        if (upd) pDiff({ comments: comments.map((x) => (x.id === c.id ? upd : x)) });
    };
    const delComment = async (commentId: string) => {
        if ((await runAction(() => client.review.deleteComment({ commentId })))?.deleted)
            pDiff({ comments: comments.filter((c) => c.id !== commentId) });
    };
    const sendReview = async () => {
        if (!tid || !openComments.length) return;
        const prompt = openComments
            .map((c) => `- ${c.filePath}:${c.lineStart} — ${c.body}`)
            .join("\n");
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
        if (upd) pEx({ prs: ex.prs.map((x) => (x.id === pr.id ? upd : x)) });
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
    const restoreCp = async (ref: string) => {
        if (
            (
                await busy(
                    "cp",
                    () => client.workspace.restoreCheckpoint({ sessionId, ref }),
                    t("Restored checkpoint {ref}", { ref }),
                )
            )?.restored
        )
            void refresh();
    };
    const createWt = async () => {
        if (!proj) return;
        const branch = ex.wtBranch.trim(),
            baseRef = ex.wtBase.trim();
        const wt = await busy(
            "wt",
            () =>
                client.workspace.createWorktree({
                    projectId: proj.id,
                    sessionId,
                    ...(branch ? { branch } : {}),
                    ...(baseRef ? { baseRef } : {}),
                }),
            t("Worktree created."),
        );
        if (wt) pEx({ wtBranch: "", wtBase: "", wts: [wt, ...ex.wts] });
    };
    const removeWt = async (worktreeId: string) => {
        if (
            (
                await busy(
                    "wt",
                    () => client.workspace.removeWorktree({ worktreeId }),
                    t("Worktree removed."),
                )
            )?.removed
        )
            pEx({ wts: ex.wts.filter((w) => w.id !== worktreeId) });
    };

    const renderComment = (c: DiffComment) => (
        <div key={c.id} className={s.commentBox}>
            <div className={s.rowBetween}>
                <div className={s.rowLeft}>
                    <Tag variant="blue" mono>
                        {t("Line {n}", { n: c.lineStart })}
                    </Tag>
                    {c.resolved && <Tag variant="emerald">{t("resolved")}</Tag>}
                </div>
                <div className={s.inlineActions}>
                    <IconBtn label={t("Resolve")} onClick={() => void toggleResolve(c)}>
                        <I.CheckIcon size={12} />
                    </IconBtn>
                    <IconBtn
                        label={t("Edit comment")}
                        onClick={() => pView({ editId: c.id, editBody: c.body })}
                    >
                        <I.PencilIcon size={11} />
                    </IconBtn>
                    <ConfirmButton
                        iconOnly
                        icon={<I.TrashIcon size={11} />}
                        ariaLabel={t("Delete comment")}
                        onConfirm={() => void delComment(c.id)}
                    />
                </div>
            </div>
            {view.editId === c.id ? (
                <div className={s.colGap4}>
                    <Textarea
                        value={view.editBody}
                        onChange={(e) => pView({ editBody: e.target.value })}
                    />
                    <div className={s.inlineActions}>
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={() => pView({ editId: undefined, editBody: "" })}
                        >
                            {t("Cancel")}
                        </Btn>
                        <Btn size="xs" variant="primary" onClick={() => void saveEdit(c.id)}>
                            {t("Save")}
                        </Btn>
                    </div>
                </div>
            ) : (
                <div className={s.text115}>{c.body}</div>
            )}
        </div>
    );

    const renderComposer = (filePath: string, line: number, side?: "old" | "new") => {
        const draft = diffUi.commentDraftByFile[filePath] ?? "";
        const setDraft = (val: string) =>
            pDiff({ commentDraftByFile: { ...diffUi.commentDraftByFile, [filePath]: val } });
        const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void addComment(filePath, line, side);
            } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                pView({ target: undefined });
            }
        };
        return (
            <div className={s.commentBox} data-testid="diff-comment-composer">
                <div className={s.metaLine}>
                    <span>{t("Review comment on")}</span>
                    <span className={s.mono}>{filePath}</span>
                    <Tag variant="blue" mono>
                        {t("Line {n}", { n: line })}
                    </Tag>
                </div>
                <Textarea
                    autoFocus
                    value={draft}
                    placeholder={t("Write review feedback... (⌘Enter to send, Esc to cancel)")}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onKey}
                />
                <div className={s.rowBetween}>
                    <Switch
                        checked={view.sendToAgent}
                        onChange={(sendToAgent) => pView({ sendToAgent })}
                        label={t("Also send to agent")}
                    />
                    <div className={s.inlineActions}>
                        <Btn size="xs" variant="ghost" onClick={() => pView({ target: undefined })}>
                            {t("Cancel")}
                        </Btn>
                        <Btn
                            size="xs"
                            variant="primary"
                            disabled={!draft.trim()}
                            onClick={() => void addComment(filePath, line, side)}
                        >
                            {t("Submit")}
                        </Btn>
                    </div>
                </div>
            </div>
        );
    };

    const renderFile = (file: GitDiffFile, fileIdx: number) => {
        const fileKey = `${file.path}:${file.staged ? "s" : "u"}`;
        const isCol = view.collapsed[fileKey] ?? (files.length > 3 && fileIdx > 0);
        const fileCmts = comments.filter((c) => c.filePath === file.path);
        const toggleCol = () => pView({ collapsed: { ...view.collapsed, [fileKey]: !isCol } });
        const toggleStage = () => void (file.staged ? unstage([file.path]) : stage([file.path]));
        const [statusCode, statusVariant] = DIFF_STATUS_BADGE[file.status] ?? ["M", "neutral"];

        const shown = new Set<string>();
        let body: ReactNode = null;
        if (!isCol) {
            const lang = detectDiffLang(file.path);
            const parsedAll = file.patch ? parseUnifiedPatch(file.patch) : [];
            const isCapped =
                !view.expandedFull[fileKey] && parsedAll.length > MAX_INITIAL_DIFF_LINES;
            const parsed = isCapped ? parsedAll.slice(0, MAX_INITIAL_DIFF_LINES) : parsedAll;
            const byLine = new Map<number, DiffComment[]>();
            for (const c of fileCmts)
                byLine.set(c.lineStart, [...(byLine.get(c.lineStart) ?? []), c]);
            const openCmt = (line: number, side?: "old" | "new") => {
                pDiff({ commentLineByFile: { ...diffUi.commentLineByFile, [file.path]: line } });
                pView({ target: { filePath: file.path, line, ...(side ? { side } : {}) } });
            };
            const wrapSt = view.wrap
                ? undefined
                : ({ whiteSpace: "pre", wordBreak: "normal" } as const);
            const showAllBtn = isCapped ? (
                <div className={s.emptyPanelState} style={{ padding: "8px 12px" }}>
                    <Btn
                        size="xs"
                        variant="secondary"
                        onClick={() =>
                            pView({ expandedFull: { ...view.expandedFull, [fileKey]: true } })
                        }
                    >
                        {t("Show all ({count})", { count: parsedAll.length })}
                    </Btn>
                </div>
            ) : null;

            body = !parsed.length ? (
                <div className={s.emptyPanelState} style={{ padding: 12 }}>
                    {t("Patch preview unavailable (+{add} -{del}).", {
                        add: file.additions,
                        del: file.deletions,
                    })}
                </div>
            ) : view.mode === "split" ? (
                <div className={s.diffLines}>
                    <table className={s.diffSplitTable}>
                        <tbody>
                            {buildSplitDiffRows(parsed).map((row, idx) => {
                                if (row.kind !== "pair")
                                    return (
                                        <tr key={idx} className={s.diffHunk}>
                                            <td colSpan={4}>{row.hunkLine?.content}</td>
                                        </tr>
                                    );
                                const l = row.left?.line,
                                    r = row.right?.line;
                                const rLine = r?.commentLine ?? l?.commentLine;
                                const lc = rLine ? byLine.get(rLine) : undefined;
                                lc?.forEach((c) => shown.add(c.id));
                                const showComp =
                                    rLine !== undefined &&
                                    view.target?.filePath === file.path &&
                                    view.target.line === rLine;
                                return (
                                    <tr key={idx}>
                                        <td
                                            className={`${s.diffSplitNum}${l?.kind === "del" ? ` ${s.diffDel}` : ""}`}
                                            onClick={() =>
                                                l?.commentLine && openCmt(l.commentLine, "old")
                                            }
                                        >
                                            {l?.oldLine ?? ""}
                                        </td>
                                        <td
                                            className={l?.kind === "del" ? s.diffDel : undefined}
                                            style={wrapSt}
                                            dangerouslySetInnerHTML={{
                                                __html: sanitizeHtml(
                                                    l ? diffLineHtml(l, lang) : "",
                                                ),
                                            }}
                                        />
                                        <td
                                            className={`${s.diffSplitNum}${r?.kind === "add" ? ` ${s.diffAdd}` : ""}`}
                                            onClick={() =>
                                                r?.commentLine && openCmt(r.commentLine, "new")
                                            }
                                        >
                                            {r?.newLine ?? ""}
                                        </td>
                                        <td
                                            className={r?.kind === "add" ? s.diffAdd : undefined}
                                            style={wrapSt}
                                        >
                                            <div
                                                dangerouslySetInnerHTML={{
                                                    __html: sanitizeHtml(
                                                        r ? diffLineHtml(r, lang) : "",
                                                    ),
                                                }}
                                            />
                                            {lc?.map(renderComment)}
                                            {showComp &&
                                                renderComposer(file.path, rLine, view.target?.side)}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    {showAllBtn}
                </div>
            ) : (
                <div className={s.diffLines}>
                    {parsed.map((line, idx) => {
                        const cls =
                            line.kind === "add"
                                ? s.diffAdd
                                : line.kind === "del"
                                  ? s.diffDel
                                  : line.kind === "hunk" || line.kind === "meta"
                                    ? s.diffHunk
                                    : "";
                        const cLine = line.commentLine;
                        const lc = cLine ? byLine.get(cLine) : undefined;
                        lc?.forEach((c) => shown.add(c.id));
                        const showComp =
                            cLine !== undefined &&
                            view.target?.filePath === file.path &&
                            view.target.line === cLine;
                        const click = () =>
                            cLine && openCmt(cLine, line.kind === "del" ? "old" : "new");
                        const html =
                            line.kind === "hunk" || line.kind === "meta"
                                ? highlightCodeHtml(line.content)
                                : diffLineHtml(line, lang);
                        return (
                            <div key={idx}>
                                <div
                                    className={`${s.diffLine}${cls ? ` ${cls}` : ""}`}
                                    style={wrapSt}
                                >
                                    <button
                                        type="button"
                                        className={s.diffGutter}
                                        title={cLine ? t("Diff review comment") : undefined}
                                        onClick={click}
                                    >
                                        {line.oldLine ?? ""}
                                    </button>
                                    <button type="button" className={s.diffGutter} onClick={click}>
                                        {line.newLine ?? ""}
                                    </button>
                                    <span
                                        className={s.flex1}
                                        dangerouslySetInnerHTML={{ __html: html }}
                                    />
                                </div>
                                {lc?.map(renderComment)}
                                {showComp && renderComposer(file.path, cLine, view.target?.side)}
                            </div>
                        );
                    })}
                    {showAllBtn}
                </div>
            );
        }

        const orphans = !isCol ? fileCmts.filter((c) => !shown.has(c.id)) : [];
        return (
            <div key={fileKey} className={s.diffCard}>
                <div className={`${s.diffFileHeader}${isCol ? "" : ` ${s.diffFileHeaderOpen}`}`}>
                    <button type="button" className={`${s.rowLeft} ${s.flex1}`} onClick={toggleCol}>
                        {isCol ? <I.ChevronRightIcon size={12} /> : <I.ChevronDownIcon size={12} />}
                        <Tag variant={statusVariant} mono>
                            {statusCode}
                        </Tag>
                        <span className={s.diffFilePath} dir="ltr" title={file.path}>
                            {file.path}
                        </span>
                    </button>
                    <div className={s.inlineActions}>
                        {file.staged && <Tag variant="emerald">{t("Staged")}</Tag>}
                        {fileCmts.length > 0 && isCol && (
                            <Tag variant="blue">{fileCmts.length}</Tag>
                        )}
                        <span className={s.diffStatAdd}>+{file.additions}</span>
                        <span className={s.diffStatDel}>-{file.deletions}</span>
                        {!view.baseRef && (
                            <>
                                <Btn size="xs" variant="ghost" onClick={toggleStage}>
                                    {t(file.staged ? "Unstage" : "Stage")}
                                </Btn>
                                <ConfirmButton
                                    size="xs"
                                    variant="ghost"
                                    label={t("Discard")}
                                    confirmLabel={t("Confirm discard?")}
                                    onConfirm={() => void discard(file.path)}
                                />
                            </>
                        )}
                        <CopyButton iconOnly text={file.path} ariaLabel={t("Copy file path")} />
                    </div>
                </div>
                {body}
                {orphans.length > 0 && (
                    <div className={s.colGap4}>
                        <div className={s.sectionSubhead} style={{ padding: "4px 10px" }}>
                            {t("Additional comments ({count})", { count: orphans.length })}
                        </div>
                        {orphans.map(renderComment)}
                    </div>
                )}
            </div>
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
                        onChange={(mode) => pView({ mode })}
                    />
                    {status?.isRepo && branchOpts.length > 0 && (
                        <SelectMenu
                            value={status.branch ?? ""}
                            options={branchOpts}
                            ariaLabel={t("Switch git branch")}
                            searchPlaceholder={t("Filter branches...")}
                            searchable
                            triggerContent={branchTrig}
                            onChange={(b) => void switchBranch(b)}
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
                    searchPlaceholder={t("Filter branches...")}
                    searchable
                    onChange={(baseRef) => pView({ baseRef })}
                />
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
                        <div className={s.inlineActions}>
                            <Btn
                                size="xs"
                                variant="primary"
                                icon={<I.SendIcon size={11} />}
                                disabled={!diffUi.commitMsg.trim() || Boolean(view.busy)}
                                onClick={() => void commit()}
                            >
                                {t(view.busy === "cm" ? "Committing..." : "Commit")}
                            </Btn>
                            <Btn
                                size="xs"
                                variant="secondary"
                                disabled={Boolean(view.busy)}
                                onClick={() => void push()}
                            >
                                {t(view.busy === "ps" ? "Pushing..." : "Push")}
                            </Btn>
                        </div>
                    </div>
                </div>
            )}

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
                                    href={pr.url}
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
                                <ConfirmButton
                                    size="xs"
                                    variant="secondary"
                                    icon={<I.RotateCcwIcon size={11} />}
                                    label={t("Restore")}
                                    confirmLabel={t("Confirm Restore")}
                                    onConfirm={() => void restoreCp(cp.ref)}
                                />
                            </div>
                        ))
                    )}
                </DiffSection>

                <DiffSection
                    title={t("Worktrees")}
                    count={ex.wts.length}
                    open={view.sec.wt}
                    onToggle={() => flipSec("wt")}
                >
                    {!proj ? (
                        <div className={s.muted11}>
                            {t("Select a project session to manage worktrees.")}
                        </div>
                    ) : (
                        <>
                            <div className={s.rowGap6}>
                                <Input
                                    size="sm"
                                    className={s.flex1}
                                    value={ex.wtBranch}
                                    placeholder={t("Branch (optional)")}
                                    onChange={(e) => pEx({ wtBranch: e.target.value })}
                                />
                                <Input
                                    size="sm"
                                    className={s.flex1}
                                    value={ex.wtBase}
                                    placeholder={t("Base ref")}
                                    onChange={(e) => pEx({ wtBase: e.target.value })}
                                />
                                <Btn
                                    size="xs"
                                    variant="secondary"
                                    icon={<I.PlusIcon size={11} />}
                                    disabled={Boolean(view.busy)}
                                    onClick={() => void createWt()}
                                >
                                    {t("Create")}
                                </Btn>
                            </div>
                            {!ex.wts.length ? (
                                <div className={s.muted11}>{t("No worktrees yet.")}</div>
                            ) : (
                                ex.wts.map((wt) => (
                                    <div key={wt.id} className={s.deviceRow}>
                                        <div className={s.colFlex1}>
                                            <span
                                                className={`${s.title12} ${s.mono} ${s.ellipsis}`}
                                            >
                                                {wt.branch}
                                            </span>
                                            <span
                                                className={`${s.muted105} ${s.mono} ${s.ellipsis}`}
                                                dir="ltr"
                                                title={wt.path}
                                            >
                                                {wt.path}
                                            </span>
                                        </div>
                                        <ConfirmButton
                                            iconOnly
                                            icon={<I.TrashIcon size={11} />}
                                            ariaLabel={t("Remove worktree")}
                                            confirmLabel={t("Confirm Remove")}
                                            onConfirm={() => void removeWt(wt.id)}
                                        />
                                    </div>
                                ))
                            )}
                        </>
                    )}
                </DiffSection>
            </div>
        </section>
    );
});
