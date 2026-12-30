import {
    selectSessionWorkspace,
    selectThreadDraft,
} from "@portable-devshell/harness-client-runtime";
import type { WorkspaceFileEntry } from "@portable-devshell/harness-contracts";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatBytes } from "../../lib/format.js";
import { highlightCodeHtml, sanitizeHtml } from "../../lib/markdown.js";
import s from "../../styles/Inspector.module.css";
import * as I from "../ui/Icons.js";
import { Btn, CopyButton, IconBtn, SearchBox, Tag } from "../ui/Primitives.js";

const PREVIEW_CAP = 180_000;

const FILES_EXT: Readonly<Record<string, string>> = Object.fromEntries(
    "ts,tsx,mts,cts:typescript|js,jsx,mjs,cjs:javascript|json:json|css:css|scss:scss|html,htm,xml,svg:xml|md,markdown:markdown|py:python|rs:rust|go:go|sh,bash,zsh:bash|yml,yaml:yaml|toml:ini|sql:sql|c,h:c|cpp,hpp:cpp|java:java|rb:ruby|php:php"
        .split("|")
        .flatMap((g) => {
            const [exts, lang] = g.split(":");
            return exts!.split(",").map((e) => [e, lang!]);
        }),
);

function guessFileLanguage(path: string): string | undefined {
    const leaf = path.split("/").pop()?.toLowerCase() ?? "";
    if (leaf === "dockerfile") return "dockerfile";
    const dot = leaf.lastIndexOf(".");
    return dot > 0 ? FILES_EXT[leaf.slice(dot + 1)] : undefined;
}

const sortFiles = (list: readonly WorkspaceFileEntry[]) =>
    [...list].sort(
        (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name),
    );

interface FilesLocalUi {
    readonly loadingList: boolean;
    readonly loadingFile: boolean;
    readonly editing: boolean;
    readonly editDraft: string;
    readonly saving: boolean;
    readonly error?: string;
}

const INIT_FILES_UI: FilesLocalUi = {
    loadingList: false,
    loadingFile: false,
    editing: false,
    editDraft: "",
    saving: false,
};

/** Workspace directory browser, syntax-highlighted previewer, inline editor, and `@file` citer. */
export const WorkspaceFilesTab = memo(function WorkspaceFilesTab({
    sessionId,
    threadId,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
}) {
    const { client, notify, requestedFileBySession, clearRequestedFile } = useHarness();
    const { projName, projPath, filesUi, tid } = useHarnessSelector(
        (st) => {
            const sess = st.server.sessions[sessionId];
            const proj = sess ? st.server.projects[sess.projectId] : undefined;
            return {
                projName: proj?.name,
                projPath: proj?.path,
                filesUi: selectSessionWorkspace(st, sessionId).files,
                tid: threadId ?? sess?.activeThreadId,
            };
        },
        (a, b) =>
            a.projName === b.projName &&
            a.projPath === b.projPath &&
            a.filesUi === b.filesUi &&
            a.tid === b.tid,
    );
    const { t } = useI18n();
    const runAction = useRunAction();

    const [ui, setUi] = useState<FilesLocalUi>(INIT_FILES_UI);
    const loadSeq = useRef(0);
    const fileSeq = useRef(0);
    const patchUi = useCallback((p: Partial<FilesLocalUi>) => setUi((x) => ({ ...x, ...p })), []);

    const target = useMemo(
        () => ({ sessionId, ...(tid ? { threadId: tid } : {}) }),
        [sessionId, tid],
    );
    const patchFiles = useCallback(
        (files: Partial<typeof filesUi>) => client.patchWorkspaceState(sessionId, { files }),
        [client, sessionId],
    );

    const loadDir = useCallback(
        async (dirPath: string) => {
            const seq = ++loadSeq.current;
            patchUi({ loadingList: true, error: undefined });
            try {
                const entries = await client.workspace.listFiles({
                    ...target,
                    ...(dirPath ? { path: dirPath } : {}),
                });
                if (loadSeq.current !== seq) return;
                patchFiles({ cwd: dirPath, entries: sortFiles(entries) });
                patchUi({ loadingList: false });
            } catch (err) {
                if (loadSeq.current === seq)
                    patchUi({
                        loadingList: false,
                        error: err instanceof Error ? err.message : String(err),
                    });
            }
        },
        [client.workspace, patchFiles, patchUi, target],
    );

    const openPath = useCallback(
        async (path: string) => {
            const seq = ++fileSeq.current;
            patchUi({ loadingFile: true, editing: false, error: undefined });
            try {
                const { content } = await client.workspace.readFile({ ...target, path });
                if (fileSeq.current !== seq) return;
                patchFiles({ openFile: { path, content } });
                patchUi({ loadingFile: false, editDraft: content });
            } catch (err) {
                if (fileSeq.current === seq)
                    patchUi({
                        loadingFile: false,
                        error: err instanceof Error ? err.message : String(err),
                    });
            }
        },
        [client.workspace, patchFiles, patchUi, target],
    );

    useEffect(() => {
        const q = filesUi.filter.trim();
        if (!q) return void loadDir(filesUi.cwd);
        const seq = ++loadSeq.current;
        const timer = window.setTimeout(() => {
            patchUi({ loadingList: true, error: undefined });
            void client.workspace
                .searchFiles({ ...target, query: q, limit: 120 })
                .then((entries) => {
                    if (loadSeq.current === seq) {
                        patchFiles({ entries: sortFiles(entries) });
                        patchUi({ loadingList: false });
                    }
                })
                .catch((err) => {
                    if (loadSeq.current === seq)
                        patchUi({
                            loadingList: false,
                            error: err instanceof Error ? err.message : String(err),
                        });
                });
        }, 160);
        return () => window.clearTimeout(timer);
    }, [client.workspace, filesUi.cwd, filesUi.filter, loadDir, patchFiles, patchUi, target]);

    const reqFile = requestedFileBySession[sessionId];
    useEffect(() => {
        if (!reqFile) return;
        clearRequestedFile(sessionId);
        let norm = reqFile.replace(/^file:\/\//u, "");
        const root = projPath?.replace(/\/+$/u, "");
        if (root && norm.startsWith(`${root}/`)) norm = norm.slice(root.length + 1);
        norm = norm.replace(/^(?:\.\/)+/u, "");
        if (norm) void openPath(norm);
    }, [clearRequestedFile, openPath, projPath, reqFile, sessionId]);

    const saveFile = async () => {
        const f = filesUi.openFile;
        if (!f || ui.saving) return;
        patchUi({ saving: true });
        const res = await runAction(
            () => client.workspace.writeFile({ ...target, path: f.path, content: ui.editDraft }),
            t("Saved {path}", { path: f.path }),
        );
        if (res?.written) {
            patchFiles({ openFile: { path: f.path, content: ui.editDraft } });
            patchUi({ saving: false, editing: false });
        } else patchUi({ saving: false });
    };

    const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            void saveFile();
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            patchUi({ editing: false, editDraft: filesUi.openFile?.content ?? "" });
        }
    };

    const cite = (path: string) => {
        if (!tid) return;
        const cleanPath = path.replace(/^(?:\.\/)+/u, "");
        const mention = `@${cleanPath}`;
        const cur = selectThreadDraft(client.store.getState(), tid).text;
        client.setDraftText(
            tid,
            `${cur}${cur.length > 0 && !/\s$/u.test(cur) ? " " : ""}${mention} `,
        );
        notify(t("Inserted {mention} into composer", { mention }), "info");
    };

    const openFile = filesUi.openFile;
    const truncated = Boolean(openFile && openFile.content.length > PREVIEW_CAP);
    const html = useMemo(() => {
        if (!openFile || ui.editing) return "";
        const txt =
            openFile.content.length > PREVIEW_CAP
                ? openFile.content.slice(0, PREVIEW_CAP)
                : openFile.content;
        return highlightCodeHtml(txt, guessFileLanguage(openFile.path));
    }, [openFile, ui.editing]);

    if (openFile) {
        const closeViewer = () => (
            patchUi({ editing: false }),
            patchFiles({ openFile: undefined })
        );
        const cancelEdit = () => patchUi({ editing: false, editDraft: openFile.content });
        const startEdit = () => patchUi({ editing: true, editDraft: openFile.content });
        return (
            <section className={s.flexColFill} data-testid="sheet-files-viewer">
                <div className={s.fileViewerHeader}>
                    <div className={`${s.rowLeft} ${s.flex1}`}>
                        <IconBtn label={t("Back to file tree")} onClick={closeViewer}>
                            <I.ArrowLeftIcon size={13} />
                        </IconBtn>
                        <span
                            className={`${s.diffFilePath} ${s.mono}`}
                            dir="ltr"
                            title={openFile.path}
                        >
                            {openFile.path}
                        </span>
                        {truncated && !ui.editing && <Tag variant="amber">{t("truncated")}</Tag>}
                    </div>
                    <div className={s.inlineActions}>
                        {ui.editing ? (
                            <>
                                <span className={s.muted105}>
                                    {t("⌘/Ctrl+S save · Esc cancel")}
                                </span>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    disabled={ui.saving}
                                    onClick={cancelEdit}
                                >
                                    {t("Cancel")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    variant="primary"
                                    disabled={ui.saving}
                                    onClick={() => void saveFile()}
                                >
                                    {t(ui.saving ? "Saving..." : "Save")}
                                </Btn>
                            </>
                        ) : (
                            <>
                                {tid && (
                                    <IconBtn
                                        label={t("Cite in composer")}
                                        onClick={() => cite(openFile.path)}
                                    >
                                        <I.QuoteIcon size={12} />
                                    </IconBtn>
                                )}
                                <CopyButton
                                    iconOnly
                                    text={openFile.path}
                                    ariaLabel={t("Copy file path")}
                                />
                                <Btn
                                    size="xs"
                                    variant="secondary"
                                    icon={<I.PencilIcon size={11} />}
                                    onClick={startEdit}
                                >
                                    {t("Edit")}
                                </Btn>
                            </>
                        )}
                    </div>
                </div>
                {ui.loadingFile ? (
                    <div className={s.emptyPanelState}>
                        <span className={s.spinner} aria-hidden="true" /> {t("Reading file...")}
                    </div>
                ) : ui.editing ? (
                    <textarea
                        className={s.fileEditor}
                        value={ui.editDraft}
                        spellCheck={false}
                        aria-label={openFile.path}
                        onChange={(e) => patchUi({ editDraft: e.target.value })}
                        onKeyDown={onKey}
                    />
                ) : (
                    <pre className={`${s.codeSurface} ${s.flex1}`} style={{ margin: 0 }}>
                        <code
                            className="hljs"
                            dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) }}
                        />
                    </pre>
                )}
            </section>
        );
    }

    const crumbs = filesUi.cwd
        ? filesUi.cwd
              .replace(/\\/gu, "/")
              .split("/")
              .filter((seg) => Boolean(seg) && seg !== ".")
        : [];
    const parentCwd = crumbs.length > 1 ? crumbs.slice(0, -1).join("/") : "";
    const countTxt = t(filesUi.entries.length === 1 ? "{count} file" : "{count} files", {
        count: filesUi.entries.length,
    });

    return (
        <section className={s.flexColFill} data-testid="sheet-files-panel">
            <div className={s.toolbar}>
                <SearchBox
                    className={s.flex1}
                    value={filesUi.filter}
                    placeholder={t("Filter workspace files...")}
                    ariaLabel={t("Filter workspace files")}
                    onChange={(filter) => patchFiles({ filter })}
                />
                <IconBtn label={t("Refresh")} onClick={() => void loadDir(crumbs.join("/"))}>
                    <I.RefreshIcon size={12} />
                </IconBtn>
            </div>
            <div className={`${s.panelHead} ${s.filesHead}`}>
                <nav className={s.filesBreadcrumbs} aria-label={t("Workspace Files")}>
                    <button
                        type="button"
                        className={`${s.filesCrumbBtn} ${s.title12}${crumbs.length === 0 ? ` ${s.filesCrumbCurrent}` : ""}`}
                        onClick={() => patchFiles({ cwd: "", filter: "" })}
                    >
                        {projName ?? t("Workspace")}
                    </button>
                    {crumbs.map((seg, i) => {
                        const dir = crumbs.slice(0, i + 1).join("/");
                        const isLast = i === crumbs.length - 1;
                        return (
                            <span key={dir} className={s.filesCrumb}>
                                <I.ChevronRightIcon size={11} className="h-muted-icon" />
                                <button
                                    type="button"
                                    className={`${s.filesCrumbBtn} ${s.text115} ${s.mono}${isLast ? ` ${s.filesCrumbCurrent}` : ""}`}
                                    dir="ltr"
                                    onClick={() => patchFiles({ cwd: dir, filter: "" })}
                                >
                                    {seg}
                                </button>
                            </span>
                        );
                    })}
                </nav>
                <div className={s.inlineActions}>
                    {crumbs.length > 0 && !filesUi.filter.trim() && (
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={() => patchFiles({ cwd: parentCwd })}
                        >
                            {t("Up")}
                        </Btn>
                    )}
                    <span className={`${s.muted11} ${s.tabularNums}`}>{countTxt}</span>
                </div>
            </div>
            <div className={s.scrollArea}>
                {ui.error && <div className={`${s.text115} ${s.textRose}`}>{ui.error}</div>}
                {ui.loadingList ? (
                    <div className={s.emptyPanelState}>
                        <span className={s.spinner} aria-hidden="true" />{" "}
                        {t("Loading workspace files...")}
                    </div>
                ) : filesUi.entries.length === 0 ? (
                    <div className={s.emptyPanelState}>{t("No matching files found.")}</div>
                ) : (
                    <div className={s.fileList}>
                        {filesUi.entries.map((e) => {
                            const cleanPath = e.path.replace(/^(?:\.\/)+/u, "");
                            const onClick = () =>
                                e.isDirectory
                                    ? patchFiles({ cwd: cleanPath, filter: "" })
                                    : void openPath(cleanPath);
                            return (
                                <div key={cleanPath} className={s.fileRowWrap}>
                                    <button
                                        type="button"
                                        className={`${s.fileRow} ${s.flex1}`}
                                        onClick={onClick}
                                    >
                                        {e.isDirectory ? (
                                            <I.FolderIcon size={12} className="h-muted-icon" />
                                        ) : (
                                            <I.FileIcon size={12} className="h-muted-icon" />
                                        )}
                                        <span
                                            className={`${s.ellipsis} ${s.flex1} ${s.mono}`}
                                            dir="ltr"
                                            title={cleanPath}
                                        >
                                            {filesUi.filter.trim() ? cleanPath : e.name}
                                        </span>
                                        {!e.isDirectory && e.size !== undefined && (
                                            <span className={`${s.muted105} ${s.tabularNums}`}>
                                                {formatBytes(e.size)}
                                            </span>
                                        )}
                                    </button>
                                    {!e.isDirectory && tid && (
                                        <span className={s.fileRowAction}>
                                            <IconBtn
                                                label={t("Cite in composer")}
                                                onClick={() => cite(cleanPath)}
                                            >
                                                <I.QuoteIcon size={11} />
                                            </IconBtn>
                                        </span>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </section>
    );
});
