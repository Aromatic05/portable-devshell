import type { DiffComment, GitDiffFile } from "@portable-devshell/harness-contracts";
import {
    Fragment,
    memo,
    useEffect,
    useMemo,
    useState,
    type MouseEvent,
    type MutableRefObject,
    type ReactNode,
} from "react";

import { useI18n } from "../../context/HarnessContext.js";
import { buildSplitDiffRows, parseUnifiedPatch, type ParsedDiffLine } from "../../lib/format.js";
import {
    getHljsVersion,
    highlightCodeHtml,
    isHljsLanguagePending,
    sanitizeHtml,
    subscribeHljs,
} from "../../lib/markdown.js";
import s from "../../styles/Inspector.module.css";
import { Btn, ConfirmButton } from "../ui/Primitives.js";
import { buildHunkPatch, extractDiffExcerpt } from "./DiffUtils.js";

const MAX_INITIAL_DIFF_LINES = 400;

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

export interface CommentTarget {
    readonly filePath: string;
    readonly anchorLine: number;
    readonly lineStart: number;
    readonly lineEnd: number;
    readonly side: "old" | "new";
    readonly excerpt?: string;
}

export interface DiffDragState {
    readonly filePath: string;
    readonly anchorLine: number;
    readonly side: "old" | "new";
}

export interface DiffFileBodyProps {
    readonly file: GitDiffFile;
    readonly fileCmts: readonly DiffComment[];
    readonly mode: "unified" | "split";
    readonly wrap: boolean;
    readonly allowHunkActions: boolean;
    readonly busy?: string;
    readonly expandedFull: boolean;
    readonly target?: CommentTarget;
    readonly dragRef: MutableRefObject<DiffDragState | null>;
    readonly onExpandFull: () => void;
    readonly onSelectTarget: (target: CommentTarget) => void;
    readonly onStageHunk: (patch: string, unstage: boolean) => void;
    readonly onDiscardHunk: (patch: string) => void;
    readonly renderComment: (c: DiffComment) => ReactNode;
    readonly renderComposer: (t: CommentTarget) => ReactNode;
}

/** Unified & split diff renderer with shared hunk actions, range selection, and inline comments. */
export const DiffFileBody = memo(function DiffFileBody({
    file,
    fileCmts,
    mode,
    wrap,
    allowHunkActions,
    busy,
    expandedFull,
    target,
    dragRef,
    onExpandFull,
    onSelectTarget,
    onStageHunk,
    onDiscardHunk,
    renderComment,
    renderComposer,
}: DiffFileBodyProps) {
    const { t } = useI18n();
    const lang = detectDiffLang(file.path);
    const [hljsVer, setHljsVer] = useState(getHljsVersion);
    const parsedAll = useMemo(
        () => (file.patch ? parseUnifiedPatch(file.patch) : []),
        [file.patch],
    );
    const isCapped = !expandedFull && parsedAll.length > MAX_INITIAL_DIFF_LINES;
    const parsed = useMemo(
        () => (isCapped ? parsedAll.slice(0, MAX_INITIAL_DIFF_LINES) : parsedAll),
        [isCapped, parsedAll],
    );
    const sanitizedLines = useMemo(() => {
        void hljsVer;
        return parsed.map((line) =>
            sanitizeHtml(
                line.kind === "hunk" || line.kind === "meta"
                    ? highlightCodeHtml(line.content)
                    : diffLineHtml(line, lang),
            ),
        );
    }, [parsed, lang, hljsVer]);
    const splitRows = useMemo(
        () => (mode === "split" ? buildSplitDiffRows(parsed) : []),
        [mode, parsed],
    );

    const langPending = Boolean(lang && parsed.length > 0 && isHljsLanguagePending(lang));
    useEffect(() => {
        if (!langPending) return undefined;
        const latest = getHljsVersion();
        if (latest !== hljsVer) {
            setHljsVer(latest);
            return undefined;
        }
        return subscribeHljs(() => setHljsVer(getHljsVersion()));
    }, [langPending, hljsVer]);

    const byLineSide = useMemo(() => {
        const map = new Map<string, DiffComment[]>();
        for (const c of fileCmts) {
            const k = `${c.lineEnd ?? c.lineStart}:${c.side ?? "new"}`;
            let list = map.get(k);
            if (!list) {
                list = [];
                map.set(k, list);
            }
            list.push(c);
        }
        return map;
    }, [fileCmts]);
    const shown = new Set<string>();
    const renderOrphans = () => {
        const orphans = fileCmts.filter((c) => !shown.has(c.id));
        return orphans.length > 0 ? (
            <div className={s.colGap4}>
                <div className={s.sectionSubhead} style={{ padding: "4px 10px" }}>
                    {t("Additional comments ({count})", { count: orphans.length })}
                </div>
                {orphans.map(renderComment)}
            </div>
        ) : null;
    };

    if (!parsed.length) {
        return (
            <>
                <div className={s.emptyPanelState} style={{ padding: 12 }}>
                    {t("Patch preview unavailable (+{add} -{del}).", {
                        add: file.additions,
                        del: file.deletions,
                    })}
                </div>
                {renderOrphans()}
            </>
        );
    }

    const selectRange = (anchorLine: number, focusLine: number, side: "old" | "new") => {
        const lineStart = Math.min(anchorLine, focusLine);
        const lineEnd = Math.max(anchorLine, focusLine);
        const excerpt = extractDiffExcerpt(parsedAll, lineStart, lineEnd, side);
        onSelectTarget({
            filePath: file.path,
            anchorLine,
            lineStart,
            lineEnd,
            side,
            ...(excerpt ? { excerpt } : {}),
        });
    };
    const gutterHandlers = (line: number | undefined, side: "old" | "new") =>
        line === undefined
            ? {}
            : {
                  onMouseDown: (e: MouseEvent) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      if (e.shiftKey && target?.filePath === file.path && target.side === side) {
                          selectRange(target.anchorLine, line, side);
                          return;
                      }
                      dragRef.current = { filePath: file.path, anchorLine: line, side };
                      selectRange(line, line, side);
                  },
                  onMouseEnter: (e: MouseEvent) => {
                      const drag = dragRef.current;
                      if (!drag) return;
                      if ((e.buttons & 1) === 0) {
                          dragRef.current = null;
                          return;
                      }
                      if (drag.filePath === file.path && drag.side === side) {
                          selectRange(drag.anchorLine, line, side);
                      }
                  },
                  onClick: (e: MouseEvent) => {
                      if (e.detail === 0) selectRange(line, line, side);
                  },
              };

    const renderHunkActions = (hunkIndex?: number) => {
        if (
            !allowHunkActions ||
            file.truncated ||
            file.status === "untracked" ||
            !file.patch ||
            hunkIndex === undefined
        ) {
            return null;
        }
        const hunkPatch = buildHunkPatch(file.patch, hunkIndex);
        if (!hunkPatch) return null;
        return (
            <span className={s.inlineActions} onClick={(e) => e.stopPropagation()}>
                <Btn
                    size="xs"
                    variant="ghost"
                    disabled={Boolean(busy)}
                    onClick={() => onStageHunk(hunkPatch, file.staged)}
                >
                    {t(file.staged ? "Unstage Hunk" : "Stage Hunk")}
                </Btn>
                {!file.staged && (
                    <ConfirmButton
                        size="xs"
                        variant="ghost"
                        label={t("Discard Hunk")}
                        confirmLabel={t("Confirm discard?")}
                        disabled={Boolean(busy)}
                        onConfirm={() => onDiscardHunk(hunkPatch)}
                    />
                )}
            </span>
        );
    };

    const isSelected = (line: number | undefined, side: "old" | "new") =>
        line !== undefined &&
        target?.filePath === file.path &&
        target.side === side &&
        line >= target.lineStart &&
        line <= target.lineEnd;
    const isEnd = (line: number | undefined, side: "old" | "new") =>
        line !== undefined &&
        target?.filePath === file.path &&
        target.lineEnd === line &&
        target.side === side;
    const wrapSt = wrap ? undefined : ({ whiteSpace: "pre", wordBreak: "normal" } as const);
    const showAllBtn = isCapped && (
        <div className={s.emptyPanelState} style={{ padding: "8px 12px" }}>
            <Btn size="xs" variant="secondary" onClick={onExpandFull}>
                {t("Show all ({count})", { count: parsedAll.length })}
            </Btn>
        </div>
    );

    if (mode === "split") {
        const renderSide = (
            cell: { readonly index: number; readonly line: ParsedDiffLine } | undefined,
            side: "old" | "new",
            hlCls: string | undefined,
            num: number | undefined,
        ) => {
            const ln = cell?.line;
            const cellCls =
                [hlCls, isSelected(ln?.commentLine, side) && s.diffLineSelected]
                    .filter(Boolean)
                    .join(" ") || undefined;
            return (
                <>
                    <td className={`${s.diffSplitNum}${cellCls ? ` ${cellCls}` : ""}`}>
                        {ln?.commentLine ? (
                            <button
                                type="button"
                                className={s.diffSplitNumBtn}
                                title={t("Diff review comment")}
                                {...gutterHandlers(ln.commentLine, side)}
                            >
                                {num ?? ""}
                            </button>
                        ) : (
                            (num ?? "")
                        )}
                    </td>
                    <td
                        className={cellCls}
                        style={wrapSt}
                        dangerouslySetInnerHTML={{
                            __html: cell ? (sanitizedLines[cell.index] ?? "") : "",
                        }}
                    />
                </>
            );
        };
        return (
            <div className={s.diffLines}>
                <table className={s.diffSplitTable}>
                    <colgroup>
                        <col style={{ width: 38 }} />
                        <col />
                        <col style={{ width: 38 }} />
                        <col />
                    </colgroup>
                    <tbody>
                        {splitRows.map((row, idx) => {
                            if (row.kind !== "pair") {
                                return (
                                    <tr key={idx} className={s.diffHunk}>
                                        <td colSpan={4}>
                                            <div className={s.diffSplitHunkBar}>
                                                <span>{row.hunkLine?.content}</span>
                                                {row.kind === "hunk" &&
                                                    renderHunkActions(row.hunkLine?.hunkIndex)}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            }
                            const l = row.left?.line;
                            const r = row.right?.line;
                            const rowCmts = [
                                ...(l?.commentLine !== undefined
                                    ? (byLineSide.get(`${l.commentLine}:old`) ?? [])
                                    : []),
                                ...(r?.commentLine !== undefined
                                    ? (byLineSide.get(`${r.commentLine}:new`) ?? [])
                                    : []),
                            ];
                            rowCmts.forEach((c) => shown.add(c.id));
                            const showComp =
                                isEnd(l?.commentLine, "old") || isEnd(r?.commentLine, "new");
                            return (
                                <Fragment key={idx}>
                                    <tr>
                                        {renderSide(
                                            row.left,
                                            "old",
                                            l?.kind === "del" ? s.diffDel : undefined,
                                            l?.oldLine,
                                        )}
                                        {renderSide(
                                            row.right,
                                            "new",
                                            r?.kind === "add" ? s.diffAdd : undefined,
                                            r?.newLine,
                                        )}
                                    </tr>
                                    {(rowCmts.length > 0 || showComp) && (
                                        <tr className={s.diffSplitCommentRow}>
                                            <td colSpan={4}>
                                                {rowCmts.map(renderComment)}
                                                {showComp && target && renderComposer(target)}
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            );
                        })}
                    </tbody>
                </table>
                {showAllBtn}
                {renderOrphans()}
            </div>
        );
    }

    return (
        <div className={s.diffLines}>
            {parsed.map((line, idx) => {
                const cLine = line.commentLine;
                const side: "old" | "new" = line.kind === "del" ? "old" : "new";
                const cls = [
                    line.kind === "add"
                        ? s.diffAdd
                        : line.kind === "del"
                          ? s.diffDel
                          : line.kind === "hunk" || line.kind === "meta"
                            ? s.diffHunk
                            : "",
                    line.kind === "hunk" && s.diffHunkRow,
                    isSelected(cLine, side) && s.diffLineSelected,
                ]
                    .filter(Boolean)
                    .join(" ");
                const lc = cLine !== undefined ? byLineSide.get(`${cLine}:${side}`) : undefined;
                lc?.forEach((c) => shown.add(c.id));
                const handlers = gutterHandlers(cLine, side);
                const sanitized = sanitizedLines[idx] ?? "";
                return (
                    <div key={idx}>
                        <div className={`${s.diffLine}${cls ? ` ${cls}` : ""}`} style={wrapSt}>
                            {line.kind === "hunk" ? (
                                <>
                                    <span
                                        className={s.flex1}
                                        dangerouslySetInnerHTML={{ __html: sanitized }}
                                    />
                                    {renderHunkActions(line.hunkIndex)}
                                </>
                            ) : (
                                <>
                                    {[line.oldLine, line.newLine].map((num, gi) => (
                                        <button
                                            key={gi}
                                            type="button"
                                            className={s.diffGutter}
                                            title={
                                                gi === 0 && cLine
                                                    ? t("Diff review comment")
                                                    : undefined
                                            }
                                            {...handlers}
                                        >
                                            {num ?? ""}
                                        </button>
                                    ))}
                                    <span
                                        className={s.flex1}
                                        dangerouslySetInnerHTML={{ __html: sanitized }}
                                    />
                                </>
                            )}
                        </div>
                        {lc?.map(renderComment)}
                        {isEnd(cLine, side) && target && renderComposer(target)}
                    </div>
                );
            })}
            {showAllBtn}
            {renderOrphans()}
        </div>
    );
});
