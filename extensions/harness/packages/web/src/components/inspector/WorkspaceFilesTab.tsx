import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    Fragment,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type MouseEvent,
    type MutableRefObject,
    type ReactNode,
} from "react";
import { useI18n } from "../../lib/i18n.js";
import { inferLanguageFromPath, tokenizeLine } from "../../lib/syntax.js";
import { MarkdownView } from "../chat/MarkdownView.js";
import * as Ic from "../ui/Icons.js";
import { Btn, Tag, useCopyFeedback, useDebouncedQuery } from "../ui/Primitives.js";

const WRAP_STORAGE_KEY = "harness.fileViewer.wrap";
const MAX_OPEN_TABS = 6;
const EMPTY_STRINGS: readonly string[] = [];
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/iu;

type FileNode =
    | {
          kind: "dir";
          name: string;
          fullPath: string;
          depth: number;
          fileCount: number;
          children: FileNode[];
      }
    | { kind: "file"; name: string; fullPath: string; depth: number };

interface LineRange {
    start: number;
    end: number;
}

function buildFileTree(paths: readonly string[]) {
    interface Dir {
        name: string;
        fullPath: string;
        dirs: Map<string, Dir>;
        files: { name: string; fullPath: string }[];
    }
    const root: Dir = { name: "", fullPath: "", dirs: new Map(), files: [] };
    for (const raw of paths) {
        const parts = raw.replace(/^\/+/u, "").split("/").filter(Boolean);
        if (!parts.length) continue;
        let cur = root;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const seg = parts[i]!;
            let sub = cur.dirs.get(seg);
            if (!sub) {
                sub = {
                    name: seg,
                    fullPath: parts.slice(0, i + 1).join("/"),
                    dirs: new Map(),
                    files: [],
                };
                cur.dirs.set(seg, sub);
            }
            cur = sub;
        }
        cur.files.push({ name: parts[parts.length - 1]!, fullPath: raw });
    }
    const allDirs: string[] = [];
    const deepDirs: string[] = [];
    const walk = (d: Dir, depth: number): { nodes: FileNode[]; count: number } => {
        const out: FileNode[] = [];
        let count = d.files.length;
        for (const subRaw of [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
            // Compact single-child folder chains (VS Code style: a/b/c)
            let cur = subRaw;
            let label = cur.name;
            while (cur.files.length === 0 && cur.dirs.size === 1) {
                const only = [...cur.dirs.values()][0]!;
                label = `${label}/${only.name}`;
                cur = only;
            }
            const r = walk(cur, depth + 1);
            allDirs.push(cur.fullPath);
            if (depth >= 2) deepDirs.push(cur.fullPath);
            count += r.count;
            out.push({
                kind: "dir",
                name: label,
                fullPath: cur.fullPath,
                depth,
                fileCount: r.count,
                children: r.nodes,
            });
        }
        for (const f of [...d.files].sort((a, b) => a.name.localeCompare(b.name)))
            out.push({ kind: "file", name: f.name, fullPath: f.fullPath, depth });
        return { nodes: out, count };
    };
    return { nodes: walk(root, 0).nodes, allDirs, deepDirs };
}

function splitFilePath(path: string): { dir: string; name: string } {
    const clean = path.replace(/\\/gu, "/").replace(/\/+$/u, "");
    const idx = clean.lastIndexOf("/");
    return idx === -1
        ? { dir: "", name: clean }
        : { dir: clean.slice(0, idx + 1), name: clean.slice(idx + 1) };
}

function formatWorkspaceFileError(
    rawErr: string,
    filePath: string,
    t: (key: string, params?: Record<string, string | number>) => string,
): { title: string; detail?: string } {
    const base = splitFilePath(filePath).name || filePath;
    const isNotFound =
        /\b404\b/u.test(rawErr) || /not found|enoent|no such file|outside workspace/iu.test(rawErr);
    if (isNotFound) {
        return {
            title: t("Could not open {file}", { file: base }),
            detail: t("File was not found in this workspace ({path}).", { path: filePath }),
        };
    }
    const cleaned = rawErr.replace(/\s+for\s+https?:\/\/\S+/iu, "").trim();
    return {
        title: t("Could not open {file}", { file: base }),
        detail: cleaned || rawErr,
    };
}

function readStoredWrap(): boolean {
    try {
        return (
            typeof window !== "undefined" && window.localStorage.getItem(WRAP_STORAGE_KEY) === "1"
        );
    } catch {
        return false;
    }
}

function scrollBoxToLine(box: HTMLElement | null, lineNum: number): void {
    if (!box) return;
    const row = box.querySelector<HTMLElement>(`[data-line="${lineNum}"]`);
    if (!row) return;
    const boxRect = box.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const relTop = rowRect.top - boxRect.top + box.scrollTop;
    const targetTop = Math.max(0, relTop - Math.max(0, (box.clientHeight - rowRect.height) / 2));
    box.scrollTop = targetTop;
}

export interface WorkspaceFilesTabProps {
    threadId?: string;
    client: HarnessClient;
    diffFiles?: readonly C.DiffFileRecord[];
    requestedFilePath?: string;
    requestedFileLine?: number;
    onConsume?: () => void;
    onCopyPath?: (path: string) => void;
    onInsertMention?: (ref: string) => void;
    escapeHandlerRef?: MutableRefObject<(() => boolean) | null>;
}

export function WorkspaceFilesTab({
    threadId,
    client,
    diffFiles = [],
    requestedFilePath,
    requestedFileLine,
    onConsume,
    onCopyPath,
    onInsertMention,
    escapeHandlerRef,
}: WorkspaceFilesTabProps) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");
    const [openTabs, setOpenTabs] = useState<string[]>([]);
    const [sel, setSel] = useState<string | undefined>();
    const [viewMode, setViewMode] = useState<"tree" | "reader">("tree");
    const [lineRange, setLineRange] = useState<LineRange | undefined>();
    const [scrollNonce, setScrollNonce] = useState(0);
    const [content, setContent] = useState<
        { path: string; content: string; truncated?: boolean } | undefined
    >();
    const [loadingFile, setLoadingFile] = useState(false);
    const [err, setErr] = useState<string | undefined>();
    const [colDirs, setColDirs] = useState<ReadonlySet<string>>(() => new Set());
    const [wrapLines, setWrapLines] = useState<boolean>(readStoredWrap);
    const [mdPreview, setMdPreview] = useState(false);
    const [findOpen, setFindOpen] = useState(false);
    const [findQuery, setFindQuery] = useState("");
    const [findIdx, setFindIdx] = useState(0);

    const { copied: copiedPath, copy: copyPathFb } = useCopyFeedback(1400);
    const { copied: copiedContent, copy: copyContentFb } = useCopyFeedback(1400);
    const req = useRef(0);
    const codeBoxRef = useRef<HTMLDivElement | null>(null);
    const findInputRef = useRef<HTMLInputElement | null>(null);

    const resetFind = useCallback(() => {
        setFindOpen(false);
        setFindQuery("");
        setFindIdx(0);
    }, []);

    const resetReader = useCallback(() => {
        req.current += 1;
        setLoadingFile(false);
        setSel(undefined);
        setContent(undefined);
        setErr(undefined);
        setLineRange(undefined);
        setMdPreview(false);
        setViewMode("tree");
        resetFind();
    }, [resetFind]);

    useEffect(
        () => () => {
            req.current += 1;
        },
        [],
    );

    useEffect(() => {
        setQuery("");
        setOpenTabs([]);
        setColDirs(new Set());
        resetReader();
    }, [threadId, resetReader]);

    const { data: queriedFiles, loading: loadingList } = useDebouncedQuery(
        Boolean(threadId),
        [threadId, query, client],
        async () =>
            (await client.listWorkspaceFiles(threadId!, query.trim() || undefined, 300)).files,
        120,
    );
    const files = threadId ? (queriedFiles ?? EMPTY_STRINGS) : EMPTY_STRINGS;

    const diffStatusByPath = useMemo(() => {
        const m = new Map<string, "A" | "M" | "D">();
        for (const f of diffFiles) {
            const badge = f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M";
            m.set(f.path, badge);
        }
        return m;
    }, [diffFiles]);

    const tree = useMemo(() => buildFileTree(files), [files]);
    useEffect(() => {
        setColDirs(files.length > 30 ? new Set(tree.deepDirs) : new Set());
    }, [files.length, tree.deepDirs]);

    const openFile = useCallback(
        (path: string, line?: number) => {
            if (!threadId) return;
            const id = ++req.current;
            const validLine = line && line > 0 ? line : undefined;
            setSel(path);
            setViewMode("reader");
            setOpenTabs((prev) =>
                prev.includes(path) ? prev : [...prev.slice(-(MAX_OPEN_TABS - 1)), path],
            );
            setLineRange(validLine ? { start: validLine, end: validLine } : undefined);
            if (validLine) setScrollNonce((n) => n + 1);
            resetFind();
            setMdPreview(false);
            setLoadingFile(true);
            setErr(undefined);
            void client
                .readWorkspaceFile(threadId, path)
                .then((r) => {
                    if (req.current === id) {
                        setContent(r);
                        // Replace raw requested path (e.g. file:// or short basename) with resolved canonical relative path
                        if (r.path && r.path !== path) {
                            setSel(r.path);
                            setOpenTabs((prev) => {
                                const next = prev.map((p) => (p === path ? r.path : p));
                                return [...new Set(next)];
                            });
                        }
                        if (validLine) setScrollNonce((n) => n + 1);
                    }
                })
                .catch((e: unknown) => {
                    if (req.current === id) {
                        setContent(undefined);
                        setErr(e instanceof Error ? e.message : String(e));
                    }
                })
                .finally(() => {
                    if (req.current === id) setLoadingFile(false);
                });
        },
        [threadId, client, resetFind],
    );

    const closeTab = useCallback(
        (path: string) => {
            const next = openTabs.filter((p) => p !== path);
            setOpenTabs(next);
            if (sel === path) {
                const fallback = next[next.length - 1];
                if (fallback) openFile(fallback);
                else resetReader();
            }
        },
        [openTabs, sel, openFile, resetReader],
    );

    const closeReader = useCallback(() => {
        if (sel) closeTab(sel);
        else setViewMode("tree");
    }, [sel, closeTab]);

    const handleEscapeDismiss = useCallback((): boolean => {
        if (findOpen) {
            resetFind();
            return true;
        }
        if (viewMode === "reader") {
            setViewMode("tree");
            return true;
        }
        return false;
    }, [findOpen, viewMode, resetFind]);

    // Bubble-phase Esc coordination: close in-file find first -> file reader back to tree -> let sheet close
    useEffect(() => {
        if (escapeHandlerRef) {
            escapeHandlerRef.current = handleEscapeDismiss;
            return () => {
                if (escapeHandlerRef.current === handleEscapeDismiss) {
                    escapeHandlerRef.current = null;
                }
            };
        }
        if (viewMode !== "reader" && !findOpen) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            const target =
                e.target instanceof HTMLElement
                    ? e.target
                    : document.activeElement instanceof HTMLElement
                      ? document.activeElement
                      : null;
            if (target?.closest(".terminal-drawer, .terminal-embedded, .xterm")) return;
            const isEditable = Boolean(
                target &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable),
            );
            if (isEditable && !target?.closest(".fv-find-bar")) return;
            if (
                document.querySelector(
                    '.ui-dialog, [role="dialog"], [role="menu"], .find-bar, .popover-menu-panel, .trigger-popover, .step-edit-choice',
                )
            ) {
                return;
            }
            if (handleEscapeDismiss()) e.preventDefault();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [escapeHandlerRef, handleEscapeDismiss, viewMode, findOpen]);

    useEffect(() => {
        if (findOpen) {
            findInputRef.current?.focus();
            findInputRef.current?.select();
        }
    }, [findOpen]);

    useEffect(() => {
        if (requestedFilePath && threadId) {
            openFile(requestedFilePath, requestedFileLine);
            onConsume?.();
        }
    }, [requestedFilePath, requestedFileLine, threadId, openFile, onConsume]);

    const rawLines = useMemo(() => (content ? content.content.split("\n") : []), [content]);
    const fileLines = useMemo(() => {
        if (!content) return [];
        const lang = inferLanguageFromPath(content.path);
        return rawLines.map((line) => tokenizeLine(line, lang));
    }, [content, rawLines]);

    const matchLines = useMemo(() => {
        const q = findQuery.trim().toLowerCase();
        if (!findOpen || !q || !rawLines.length) return [];
        const hits: number[] = [];
        for (let i = 0; i < rawLines.length; i += 1) {
            if (rawLines[i]!.toLowerCase().includes(q)) hits.push(i + 1);
        }
        return hits;
    }, [findOpen, findQuery, rawLines]);

    const matchLineSet = useMemo(() => new Set(matchLines), [matchLines]);
    const safeFindIdx = matchLines.length > 0 ? findIdx % matchLines.length : 0;
    const activeMatchLine = matchLines[safeFindIdx];

    // Scroll container-locally (never scrollIntoView on ancestors, avoiding clipped top lines!)
    useEffect(() => {
        if (loadingFile || !content || mdPreview) return;
        const target = activeMatchLine ?? lineRange?.start;
        if (!target) return;
        scrollBoxToLine(codeBoxRef.current, target);
    }, [loadingFile, content, mdPreview, activeMatchLine, lineRange?.start, scrollNonce]);

    const toggleWrap = () => {
        setWrapLines((prev) => {
            const next = !prev;
            try {
                window.localStorage.setItem(WRAP_STORAGE_KEY, next ? "1" : "0");
            } catch {
                /* ignore storage errors */
            }
            return next;
        });
    };

    const handleLineClick = (lineNum: number, e: MouseEvent<HTMLButtonElement>) => {
        if (e.shiftKey && lineRange) {
            const start = Math.min(lineRange.start, lineNum);
            const end = Math.max(lineRange.start, lineNum);
            setLineRange({ start, end });
        } else if (lineRange && lineRange.start === lineNum && lineRange.end === lineNum) {
            setLineRange(undefined);
        } else {
            setLineRange({ start: lineNum, end: lineNum });
        }
    };

    const handleFindKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            resetFind();
            return;
        }
        if (e.key === "Enter" && matchLines.length > 0) {
            e.preventDefault();
            setFindIdx((i) =>
                e.shiftKey
                    ? (i - 1 + matchLines.length) % matchLines.length
                    : (i + 1) % matchLines.length,
            );
        }
    };

    if (!threadId) {
        return (
            <div className="empty-panel-state">
                <Ic.FileIcon size={16} />
                <span>{t("Select a session to browse workspace files.")}</span>
            </div>
        );
    }

    const displayPath = content?.path ?? sel ?? "";
    const isMarkdown = MARKDOWN_EXT_RE.test(displayPath);
    const lineRefSuffix = lineRange
        ? lineRange.start === lineRange.end
            ? `:L${lineRange.start}`
            : `:L${lineRange.start}-L${lineRange.end}`
        : "";

    const renderOpenTabsStrip = () =>
        openTabs.length > 0 ? (
            <div className="fv-tabs" role="tablist" aria-label={t("Open files")}>
                {openTabs.map((fp) => {
                    const active = viewMode === "reader" && sel === fp;
                    const badge = diffStatusByPath.get(fp);
                    return (
                        <div
                            key={fp}
                            className={`fv-tab${active ? " fv-tab--active" : ""}`}
                            title={fp}
                        >
                            <button
                                type="button"
                                role="tab"
                                aria-selected={active}
                                className="fv-tab-btn mono"
                                dir="ltr"
                                onClick={() => {
                                    if (sel === fp) setViewMode("reader");
                                    else openFile(fp);
                                }}
                            >
                                <span className="fv-tab-name">{splitFilePath(fp).name}</span>
                                {badge && (
                                    <span className={`fv-git-badge fv-git-badge--${badge}`}>
                                        {badge}
                                    </span>
                                )}
                            </button>
                            <button
                                type="button"
                                className="fv-tab-close"
                                aria-label={t("Close {file}", { file: splitFilePath(fp).name })}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    closeTab(fp);
                                }}
                            >
                                <Ic.XIcon size={10} />
                            </button>
                        </div>
                    );
                })}
            </div>
        ) : null;

    if (viewMode === "reader" && sel) {
        const { dir: dirPrefix, name: parsedName } = splitFilePath(displayPath);
        const fileName = parsedName || displayPath;
        return (
            <div
                className="sheet-files-panel sheet-files-panel--reader"
                data-testid="sheet-files-panel"
            >
                {renderOpenTabsStrip()}
                <div className="fv-viewer" data-testid="sheet-file-viewer">
                    <div className="fv-head">
                        <div className="fv-head-left">
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Back to file tree")}
                                title={t("Back to file tree (Esc)")}
                                data-testid="fv-back-btn"
                                onClick={() => setViewMode("tree")}
                            >
                                <Ic.ArrowLeftIcon size={13} />
                            </button>
                            <div className="fv-path-wrap mono" dir="ltr" title={displayPath}>
                                {dirPrefix && <span className="fv-path-dir">{dirPrefix}</span>}
                                <span className="fv-path-name">{fileName}</span>
                                {lineRefSuffix && (
                                    <span className="fv-path-line">{lineRefSuffix}</span>
                                )}
                            </div>
                            {content && (
                                <span className="fv-line-count mono tabular-nums">
                                    {t("{count} lines", { count: rawLines.length })}
                                </span>
                            )}
                            {content?.truncated && <Tag variant="amber">{t("truncated")}</Tag>}
                        </div>
                        <div className="fv-head-actions">
                            {content && !mdPreview && (
                                <button
                                    type="button"
                                    className={`fv-icon-btn${findOpen ? " fv-icon-btn--active" : ""}`}
                                    aria-label={t("Find in file")}
                                    title={t("Find in file")}
                                    data-testid="fv-find-btn"
                                    onClick={() => {
                                        setFindOpen((v) => !v);
                                        setFindIdx(0);
                                    }}
                                >
                                    <Ic.SearchIcon size={12} />
                                </button>
                            )}
                            {content && isMarkdown && (
                                <button
                                    type="button"
                                    className={`fv-text-btn${mdPreview ? " fv-text-btn--active" : ""}`}
                                    data-testid="fv-md-toggle"
                                    onClick={() => setMdPreview((v) => !v)}
                                >
                                    {mdPreview ? t("Source") : t("Preview")}
                                </button>
                            )}
                            {content && !mdPreview && (
                                <button
                                    type="button"
                                    className={`fv-text-btn${wrapLines ? " fv-text-btn--active" : ""}`}
                                    aria-pressed={wrapLines}
                                    title={t("Toggle word wrap")}
                                    data-testid="fv-wrap-btn"
                                    onClick={toggleWrap}
                                >
                                    {t("Wrap")}
                                </button>
                            )}
                            {onInsertMention && displayPath && (
                                <button
                                    type="button"
                                    className="fv-text-btn mono"
                                    title={t("Cite in composer")}
                                    data-testid="fv-cite-btn"
                                    onClick={() =>
                                        onInsertMention(`${displayPath}${lineRefSuffix}`)
                                    }
                                >
                                    @
                                </button>
                            )}
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Copy file path")}
                                title={copiedPath ? t("Copied") : t("Copy file path")}
                                data-testid="fv-copy-path-btn"
                                onClick={() => {
                                    const text = `${displayPath}${lineRefSuffix}`;
                                    copyPathFb(text);
                                    onCopyPath?.(text);
                                }}
                            >
                                {copiedPath ? (
                                    <Ic.CheckIcon size={12} />
                                ) : (
                                    <Ic.LinkIcon size={12} />
                                )}
                            </button>
                            {content && (
                                <button
                                    type="button"
                                    className="fv-icon-btn"
                                    aria-label={t("Copy file content")}
                                    title={copiedContent ? t("Copied") : t("Copy file content")}
                                    data-testid="fv-copy-content-btn"
                                    onClick={() => copyContentFb(content.content)}
                                >
                                    {copiedContent ? (
                                        <Ic.CheckIcon size={12} />
                                    ) : (
                                        <Ic.CopyIcon size={12} />
                                    )}
                                </button>
                            )}
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Reload file")}
                                title={t("Reload file")}
                                onClick={() => openFile(displayPath, lineRange?.start)}
                            >
                                <Ic.RefreshIcon size={12} />
                            </button>
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Close file preview")}
                                title={t("Close file preview")}
                                data-testid="fv-close-btn"
                                onClick={closeReader}
                            >
                                <Ic.XIcon size={13} />
                            </button>
                        </div>
                    </div>

                    {findOpen && content && !mdPreview && (
                        <div className="fv-find-bar" role="search" data-testid="fv-find-bar">
                            <Ic.SearchIcon size={12} className="fv-find-icon" />
                            <input
                                ref={findInputRef}
                                type="search"
                                className="fv-find-input"
                                aria-label={t("Find in file")}
                                placeholder={t("Find in file...")}
                                value={findQuery}
                                onChange={(e) => {
                                    setFindQuery(e.target.value);
                                    setFindIdx(0);
                                }}
                                onKeyDown={handleFindKey}
                            />
                            {findQuery.trim().length > 0 && (
                                <span className="fv-find-count mono tabular-nums">
                                    {matchLines.length > 0
                                        ? `${safeFindIdx + 1}/${matchLines.length}`
                                        : "0/0"}
                                </span>
                            )}
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Previous match")}
                                disabled={matchLines.length === 0}
                                onClick={() =>
                                    setFindIdx(
                                        (i) => (i - 1 + matchLines.length) % matchLines.length,
                                    )
                                }
                            >
                                <Ic.ChevronUpIcon size={12} />
                            </button>
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Next match")}
                                disabled={matchLines.length === 0}
                                onClick={() => setFindIdx((i) => (i + 1) % matchLines.length)}
                            >
                                <Ic.ChevronDownIcon size={12} />
                            </button>
                            <button
                                type="button"
                                className="fv-icon-btn"
                                aria-label={t("Close find")}
                                onClick={resetFind}
                            >
                                <Ic.XIcon size={12} />
                            </button>
                        </div>
                    )}

                    {loadingFile ? (
                        <div className="sheet-muted-note">{t("Reading file...")}</div>
                    ) : err ? (
                        (() => {
                            const formatted = formatWorkspaceFileError(err, sel, t);
                            const base = splitFilePath(sel).name;
                            return (
                                <div
                                    className="fv-error"
                                    data-testid="sheet-file-error"
                                    role="alert"
                                >
                                    <div className="fv-error-title">{formatted.title}</div>
                                    {formatted.detail && (
                                        <div className="fv-error-detail">{formatted.detail}</div>
                                    )}
                                    <div className="fv-error-actions">
                                        {base && (
                                            <Btn
                                                size="xs"
                                                icon={<Ic.SearchIcon size={11} />}
                                                onClick={() => {
                                                    setQuery(base);
                                                    setViewMode("tree");
                                                }}
                                            >
                                                {t("Filter in workspace")}
                                            </Btn>
                                        )}
                                        <Btn size="xs" variant="ghost" onClick={closeReader}>
                                            {t("Close")}
                                        </Btn>
                                    </div>
                                </div>
                            );
                        })()
                    ) : content ? (
                        mdPreview && isMarkdown ? (
                            <div className="fv-markdown" data-testid="fv-markdown-preview">
                                <MarkdownView
                                    text={content.content}
                                    onOpenFile={(p, l) => openFile(p, l)}
                                />
                            </div>
                        ) : (
                            <div
                                ref={codeBoxRef}
                                className={`fv-code mono${wrapLines ? " fv-code--wrap" : ""}`}
                                dir="ltr"
                                data-testid="sheet-file-code"
                            >
                                {fileLines.map((tokens, idx) => {
                                    const lineNum = idx + 1;
                                    const isSelected =
                                        lineRange !== undefined &&
                                        lineNum >= lineRange.start &&
                                        lineNum <= lineRange.end;
                                    const isMatch =
                                        findOpen &&
                                        findQuery.trim().length > 0 &&
                                        matchLineSet.has(lineNum);
                                    const isActiveMatch = activeMatchLine === lineNum;
                                    const isHighlighted = isSelected || isActiveMatch;
                                    return (
                                        <div
                                            key={lineNum}
                                            data-line={lineNum}
                                            data-highlighted={isHighlighted ? "true" : undefined}
                                            className={`fv-line${isHighlighted ? " fv-line--highlight" : isMatch ? " fv-line--match" : ""}`}
                                        >
                                            <button
                                                type="button"
                                                className="fv-line-num tabular-nums"
                                                aria-label={`Line ${lineNum}`}
                                                onClick={(e) => handleLineClick(lineNum, e)}
                                            >
                                                {lineNum}
                                            </button>
                                            <span className="fv-line-text">
                                                {tokens.length === 0
                                                    ? " "
                                                    : tokens.map((tok, ti) =>
                                                          tok.kind === "plain" ? (
                                                              <Fragment key={ti}>
                                                                  {tok.value}
                                                              </Fragment>
                                                          ) : (
                                                              <span
                                                                  key={ti}
                                                                  className={`tok-${tok.kind}`}
                                                              >
                                                                  {tok.value}
                                                              </span>
                                                          ),
                                                      )}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )
                    ) : null}
                </div>
            </div>
        );
    }

    // File Tree view
    const searching = query.trim().length > 0;
    const allCol = tree.allDirs.length > 0 && colDirs.size >= tree.allDirs.length;
    const toggleDir = (p: string) =>
        setColDirs((prev) => {
            const s = new Set(prev);
            if (s.has(p)) s.delete(p);
            else s.add(p);
            return s;
        });

    const renderFileRow = (fp: string, label: string, padLeft?: number) => {
        const badge = diffStatusByPath.get(fp);
        return (
            <button
                key={fp}
                type="button"
                role="option"
                aria-label={padLeft !== undefined ? fp : undefined}
                title={padLeft !== undefined ? fp : undefined}
                aria-selected={sel === fp}
                className={`sheet-file-row${sel === fp ? " sheet-file-row--active" : ""}`}
                style={padLeft !== undefined ? { paddingLeft: padLeft } : undefined}
                onClick={() => openFile(fp)}
            >
                <Ic.FileIcon size={12} />
                <span className="sheet-file-path mono" dir="ltr">
                    {label}
                </span>
                {badge && <span className={`fv-git-badge fv-git-badge--${badge}`}>{badge}</span>}
            </button>
        );
    };

    const renderNodes = (nodes: readonly FileNode[]): ReactNode =>
        nodes.map((n) => {
            if (n.kind === "file") return renderFileRow(n.fullPath, n.name, 10 + n.depth * 12);
            const col = colDirs.has(n.fullPath);
            return (
                <div key={`d:${n.fullPath}`}>
                    <button
                        type="button"
                        className="sheet-dir-row"
                        style={{ paddingLeft: 6 + n.depth * 12 }}
                        aria-expanded={!col}
                        onClick={() => toggleDir(n.fullPath)}
                    >
                        {col ? (
                            <Ic.ChevronRightIcon size={11} className="sheet-dir-chevron" />
                        ) : (
                            <Ic.ChevronDownIcon size={11} className="sheet-dir-chevron" />
                        )}
                        <Ic.FolderIcon size={12} className="sheet-dir-chevron" />
                        <span className="sheet-dir-name mono" dir="ltr">
                            {n.name}
                        </span>
                        <span className="sheet-dir-count tabular-nums">{n.fileCount}</span>
                    </button>
                    {!col && renderNodes(n.children)}
                </div>
            );
        });

    return (
        <div className="sheet-files-panel" data-testid="sheet-files-panel">
            {renderOpenTabsStrip()}
            <div className="sheet-files-search">
                <Ic.SearchIcon size={13} className="sheet-files-search-icon" />
                <input
                    type="search"
                    className="ui-input ui-input--sm sheet-files-input"
                    aria-label={t("Filter workspace files")}
                    placeholder={t("Filter workspace files...")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                />
            </div>
            {!searching && tree.allDirs.length > 0 && (
                <div className="sheet-files-toolbar">
                    <span className="tabular-nums">
                        {t(files.length === 1 ? "{count} file" : "{count} files", {
                            count: files.length,
                        })}
                    </span>
                    <button
                        type="button"
                        className="sheet-files-tree-toggle"
                        onClick={() => setColDirs(allCol ? new Set() : new Set(tree.allDirs))}
                    >
                        {allCol ? t("Expand all") : t("Collapse all")}
                    </button>
                </div>
            )}
            <div className="sheet-files-list" role="listbox" aria-label={t("Workspace Files")}>
                {loadingList && !files.length ? (
                    <div className="sheet-muted-note">{t("Loading workspace files...")}</div>
                ) : !files.length ? (
                    <div className="sheet-muted-note">{t("No matching files found.")}</div>
                ) : searching ? (
                    files.map((fp) => renderFileRow(fp, fp))
                ) : (
                    renderNodes(tree.nodes)
                )}
            </div>
        </div>
    );
}
