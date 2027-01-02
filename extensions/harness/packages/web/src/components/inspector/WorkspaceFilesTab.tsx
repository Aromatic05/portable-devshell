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
import {
    countLines,
    focusComposerInput,
    formatFencedQuote,
    formatLineRange,
    getSelectedLineRange,
    type SelectedLineRange,
} from "../../lib/quote.js";
import s from "../../styles/Inspector.module.css";
import { Dialog } from "../ui/Dialog.js";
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
    readonly saving: boolean;
    readonly searchMode: "filename" | "content";
    readonly error?: string;
}

interface OpenFileTab {
    readonly path: string;
    readonly content: string;
    readonly line?: number;
    readonly editing: boolean;
    readonly editDraft: string;
}

function parsePathWithLine(raw: string): { readonly path: string; readonly line?: number } {
    const m = raw.match(/(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/iu);
    if (!m) return { path: raw };
    const n = Number(m[1] ?? m[2]);
    return { path: raw.slice(0, m.index), ...(n > 0 ? { line: n } : {}) };
}

const INIT_FILES_UI: FilesLocalUi = {
    loadingList: false,
    loadingFile: false,
    saving: false,
    searchMode: "filename",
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
    const [tabs, setTabs] = useState<readonly OpenFileTab[]>(() =>
        filesUi.openFile
            ? [
                  {
                      path: filesUi.openFile.path,
                      content: filesUi.openFile.content,
                      editing: false,
                      editDraft: filesUi.openFile.content,
                  },
              ]
            : [],
    );
    const [activePath, setActivePath] = useState<string | null>(filesUi.openFile?.path ?? null);
    const [lineBand, setLineBand] = useState<{
        readonly top: number;
        readonly height: number;
        readonly width: number;
    } | null>(null);
    const [pendingDiscard, setPendingDiscard] = useState<{
        readonly path: string;
        readonly onConfirm: () => void;
    } | null>(null);
    const [fileSelection, setFileSelection] = useState<SelectedLineRange | null>(null);
    const loadSeq = useRef(0);
    const fileSeq = useRef(0);
    const codeWrapRef = useRef<HTMLDivElement | null>(null);
    const preRef = useRef<HTMLPreElement | null>(null);
    const patchUi = useCallback((p: Partial<FilesLocalUi>) => setUi((x) => ({ ...x, ...p })), []);
    const updateTab = useCallback(
        (path: string, patch: Partial<OpenFileTab>) =>
            setTabs((prev) => prev.map((tab) => (tab.path === path ? { ...tab, ...patch } : tab))),
        [],
    );

    useEffect(() => {
        setTabs(
            filesUi.openFile
                ? [
                      {
                          path: filesUi.openFile.path,
                          content: filesUi.openFile.content,
                          editing: false,
                          editDraft: filesUi.openFile.content,
                      },
                  ]
                : [],
        );
        setActivePath(filesUi.openFile?.path ?? null);
        // Reset local tabs only when switching sessions.
    }, [sessionId]);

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
        async (rawPath: string, explicitLine?: number) => {
            const parsed = parsePathWithLine(rawPath);
            const path = parsed.path;
            const line = explicitLine ?? parsed.line;
            const existing = tabs.find((tab) => tab.path === path);
            if (existing?.editing) {
                setActivePath(path);
                if (line !== undefined) updateTab(path, { line });
                patchFiles({ openFile: { path: existing.path, content: existing.content } });
                return;
            }
            if (existing) setActivePath(path);
            const seq = ++fileSeq.current;
            patchUi({ loadingFile: true, error: undefined });
            try {
                const { content } = await client.workspace.readFile({ ...target, path });
                if (fileSeq.current !== seq) return;
                const nextTab: OpenFileTab = {
                    path,
                    content,
                    ...(line !== undefined ? { line } : {}),
                    editing: false,
                    editDraft: content,
                };
                setTabs((prev) =>
                    prev.some((tItem) => tItem.path === path)
                        ? prev.map((tItem) => (tItem.path === path ? nextTab : tItem))
                        : [...prev, nextTab],
                );
                setActivePath(path);
                patchFiles({ openFile: { path, content } });
                patchUi({ loadingFile: false });
            } catch (err) {
                if (fileSeq.current === seq)
                    patchUi({
                        loadingFile: false,
                        error: err instanceof Error ? err.message : String(err),
                    });
            }
        },
        [client.workspace, patchFiles, patchUi, tabs, target, updateTab],
    );

    useEffect(() => {
        const q = filesUi.filter.trim();
        if (!q) return void loadDir(filesUi.cwd);
        const seq = ++loadSeq.current;
        const timer = window.setTimeout(() => {
            patchUi({ loadingList: true, error: undefined });
            void client.workspace
                .searchFiles({ ...target, query: q, mode: ui.searchMode, limit: 120 })
                .then((entries) => {
                    if (loadSeq.current === seq) {
                        patchFiles({
                            entries: ui.searchMode === "content" ? entries : sortFiles(entries),
                        });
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
    }, [
        client.workspace,
        filesUi.cwd,
        filesUi.filter,
        loadDir,
        patchFiles,
        patchUi,
        target,
        ui.searchMode,
    ]);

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
        const tab = tabs.find((item) => item.path === activePath);
        if (!tab || ui.saving) return;
        patchUi({ saving: true });
        const res = await runAction(
            () => client.workspace.writeFile({ ...target, path: tab.path, content: tab.editDraft }),
            t("Saved {path}", { path: tab.path }),
        );
        if (res?.written) {
            updateTab(tab.path, { content: tab.editDraft, editing: false });
            patchFiles({ openFile: { path: tab.path, content: tab.editDraft } });
            patchUi({ saving: false });
        } else patchUi({ saving: false });
    };

    const runWithDiscardGuard = (tab: OpenFileTab, action: () => void) => {
        if (!tab.editing || tab.editDraft === tab.content) return action();
        setPendingDiscard({ path: tab.path, onConfirm: action });
    };

    const performCloseTab = (path: string) => {
        const next = tabs.filter((item) => item.path !== path);
        setTabs(next);
        if (activePath === path) {
            const fallback = next[next.length - 1] ?? null;
            setActivePath(fallback?.path ?? null);
            patchFiles({
                openFile: fallback ? { path: fallback.path, content: fallback.content } : undefined,
            });
        }
    };

    const closeTab = (path: string) => {
        const tab = tabs.find((item) => item.path === path);
        if (!tab) return;
        runWithDiscardGuard(tab, () => performCloseTab(path));
    };

    const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            void saveFile();
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            const tab = tabs.find((item) => item.path === activePath);
            if (tab)
                runWithDiscardGuard(tab, () =>
                    updateTab(tab.path, { editing: false, editDraft: tab.content }),
                );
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

    const quoteOpenFile = (tab: OpenFileTab, selection: SelectedLineRange | null) => {
        if (!tid) return;
        const cleanPath = tab.path.replace(/^(?:\.\/)+/u, "");
        const lang = guessFileLanguage(cleanPath) ?? "";
        const rangeLabel = selection
            ? formatLineRange(selection.startLine, selection.endLine)
            : formatLineRange(1, countLines(tab.content));
        const source = `${cleanPath}:${rangeLabel}`;
        client.setDraftQuote(tid, {
            itemId: `file:${source}`,
            source,
            text: formatFencedQuote(selection ? selection.text : tab.content, lang),
        });
        if (selection) {
            window.getSelection()?.removeAllRanges();
            setFileSelection(null);
        }
        window.requestAnimationFrame(() => focusComposerInput(true));
        notify(t("Quoted {source} into composer", { source }), "info");
    };

    const activeTab = activePath ? (tabs.find((item) => item.path === activePath) ?? null) : null;
    const truncated = Boolean(activeTab && activeTab.content.length > PREVIEW_CAP);
    const html = useMemo(() => {
        if (!activeTab || activeTab.editing) return "";
        const txt =
            activeTab.content.length > PREVIEW_CAP
                ? activeTab.content.slice(0, PREVIEW_CAP)
                : activeTab.content;
        return highlightCodeHtml(txt, guessFileLanguage(activeTab.path));
    }, [activeTab]);

    const canSelectFile = Boolean(activeTab && !activeTab.editing);
    useEffect(() => {
        setFileSelection(null);
        if (!canSelectFile) return undefined;
        const onSelectionChange = () => {
            const pre = preRef.current;
            const next = pre ? getSelectedLineRange(pre, window.getSelection()) : null;
            setFileSelection((prev) =>
                prev === next ||
                (prev &&
                    next &&
                    prev.startLine === next.startLine &&
                    prev.endLine === next.endLine &&
                    prev.text === next.text)
                    ? prev
                    : next,
            );
        };
        document.addEventListener("selectionchange", onSelectionChange);
        return () => document.removeEventListener("selectionchange", onSelectionChange);
    }, [activePath, canSelectFile]);

    useEffect(() => {
        const line = activeTab?.line;
        const pre = preRef.current;
        const wrap = codeWrapRef.current;
        if (!line || !pre || !wrap || activeTab?.editing) {
            setLineBand(null);
            return;
        }
        const cs = window.getComputedStyle(pre);
        const lh = parseFloat(cs.lineHeight) || 18;
        const padTop = parseFloat(cs.paddingTop) || 0;
        const top = padTop + (line - 1) * lh;
        setLineBand({ top, height: lh, width: pre.scrollWidth });
        wrap.scrollTop = Math.max(0, top - lh * 4);
    }, [activeTab?.editing, activeTab?.line, activeTab?.path, html]);

    const tabBar = tabs.length > 0 && (
        <div className={s.fileTabBar} role="tablist" aria-label={t("Open files")}>
            {tabs.map((tab) => {
                const isActive = tab.path === activePath;
                const dirty = tab.editing && tab.editDraft !== tab.content;
                const leaf = tab.path.split("/").pop() ?? tab.path;
                return (
                    <div
                        key={tab.path}
                        role="tab"
                        aria-selected={isActive}
                        title={tab.path}
                        className={`${s.fileTab}${isActive ? ` ${s.fileTabActive}` : ""}`}
                        onClick={() => {
                            setActivePath(tab.path);
                            patchFiles({ openFile: { path: tab.path, content: tab.content } });
                        }}
                    >
                        <span className={s.mono}>{leaf}</span>
                        {dirty && (
                            <span className={s.fileDirtyDot} title={t("Unsaved changes")}>
                                ●
                            </span>
                        )}
                        <button
                            type="button"
                            className={s.fileTabClose}
                            aria-label={t("Close")}
                            onClick={(e) => {
                                e.stopPropagation();
                                closeTab(tab.path);
                            }}
                        >
                            <I.XIcon size={10} />
                        </button>
                    </div>
                );
            })}
        </div>
    );

    const discardDialog = pendingDiscard && (
        <Dialog
            open
            title={t("Unsaved changes")}
            size="sm"
            onClose={() => setPendingDiscard(null)}
            footer={
                <>
                    <Btn size="sm" variant="ghost" onClick={() => setPendingDiscard(null)}>
                        {t("Cancel")}
                    </Btn>
                    <Btn
                        size="sm"
                        variant="danger"
                        onClick={() => {
                            const fn = pendingDiscard.onConfirm;
                            setPendingDiscard(null);
                            fn();
                        }}
                    >
                        {t("Discard")}
                    </Btn>
                </>
            }
        >
            <p style={{ margin: 0, fontSize: 13 }}>
                {t("Discard unsaved changes to {path}?", { path: pendingDiscard.path })}
            </p>
        </Dialog>
    );

    if (activeTab) {
        const backToTree = () => setActivePath(null);
        const cancelEdit = () =>
            runWithDiscardGuard(activeTab, () =>
                updateTab(activeTab.path, { editing: false, editDraft: activeTab.content }),
            );
        const startEdit = () =>
            updateTab(activeTab.path, {
                editing: true,
                editDraft: activeTab.content,
                line: undefined,
            });
        const dirty = activeTab.editing && activeTab.editDraft !== activeTab.content;
        return (
            <section className={s.flexColFill} data-testid="sheet-files-viewer">
                {discardDialog}
                {tabBar}
                <div className={s.fileViewerHeader}>
                    <div className={`${s.rowLeft} ${s.flex1}`}>
                        <IconBtn label={t("Back to file tree")} onClick={backToTree}>
                            <I.ArrowLeftIcon size={13} />
                        </IconBtn>
                        <span
                            className={`${s.diffFilePath} ${s.mono}`}
                            dir="ltr"
                            title={activeTab.path}
                        >
                            {activeTab.path}
                            {activeTab.line ? `:${activeTab.line}` : ""}
                        </span>
                        {dirty && <Tag variant="amber">{t("modified")}</Tag>}
                        {truncated && !activeTab.editing && (
                            <Tag variant="amber">{t("truncated")}</Tag>
                        )}
                    </div>
                    <div className={s.inlineActions}>
                        {activeTab.editing ? (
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
                                {tid &&
                                    (fileSelection ? (
                                        <button
                                            type="button"
                                            className="h-btn h-btn-secondary h-btn-xs"
                                            data-testid="file-quote-selection-btn"
                                            aria-label={t("Quote Selection")}
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={() => quoteOpenFile(activeTab, fileSelection)}
                                        >
                                            <I.QuoteIcon size={11} />
                                            <span>{t("Quote Selection")}</span>
                                            <span className={s.quoteLineBadge}>
                                                {formatLineRange(
                                                    fileSelection.startLine,
                                                    fileSelection.endLine,
                                                    true,
                                                )}
                                            </span>
                                        </button>
                                    ) : (
                                        <IconBtn
                                            label={t("Quote File")}
                                            testId="file-quote-btn"
                                            onClick={() => quoteOpenFile(activeTab, null)}
                                        >
                                            <I.QuoteIcon size={12} />
                                        </IconBtn>
                                    ))}
                                <CopyButton
                                    iconOnly
                                    text={activeTab.path}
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
                ) : activeTab.editing ? (
                    <textarea
                        className={s.fileEditor}
                        value={activeTab.editDraft}
                        spellCheck={false}
                        aria-label={activeTab.path}
                        onChange={(e) => updateTab(activeTab.path, { editDraft: e.target.value })}
                        onKeyDown={onKey}
                    />
                ) : (
                    <div ref={codeWrapRef} className={s.fileCodeWrap}>
                        {lineBand && (
                            <div
                                className={s.fileLineHighlight}
                                style={{
                                    top: lineBand.top,
                                    height: lineBand.height,
                                    minWidth: "100%",
                                    width: lineBand.width,
                                }}
                            />
                        )}
                        <pre
                            ref={preRef}
                            className={`${s.codeSurface} ${s.flex1}`}
                            style={{ margin: 0, overflow: "visible", whiteSpace: "pre" }}
                        >
                            <code
                                className="hljs"
                                dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) }}
                            />
                        </pre>
                    </div>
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
            {discardDialog}
            {tabBar}
            <div className={s.toolbar}>
                <SearchBox
                    className={s.flex1}
                    value={filesUi.filter}
                    placeholder={
                        ui.searchMode === "content"
                            ? t("Search inside files...")
                            : t("Filter workspace files...")
                    }
                    ariaLabel={t("Filter workspace files")}
                    onChange={(filter) => patchFiles({ filter })}
                />
                <Btn
                    size="xs"
                    variant={ui.searchMode === "content" ? "secondary" : "ghost"}
                    onClick={() =>
                        patchUi({
                            searchMode: ui.searchMode === "filename" ? "content" : "filename",
                        })
                    }
                >
                    {t(ui.searchMode === "content" ? "Content" : "Files")}
                </Btn>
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
                            const rowKey =
                                e.line !== undefined ? `${cleanPath}:${e.line}` : cleanPath;
                            const onClick = () =>
                                e.isDirectory
                                    ? patchFiles({ cwd: cleanPath, filter: "" })
                                    : void openPath(cleanPath, e.line);
                            return (
                                <div key={rowKey} className={s.fileRowWrap}>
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
                                        <span className={`${s.ellipsis} ${s.flex1}`}>
                                            <span className={s.mono} dir="ltr" title={cleanPath}>
                                                {filesUi.filter.trim() ? cleanPath : e.name}
                                                {e.line !== undefined ? `:${e.line}` : ""}
                                            </span>
                                            {e.snippet && (
                                                <span className={s.fileSearchSnippet}>
                                                    {e.snippet}
                                                </span>
                                            )}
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
