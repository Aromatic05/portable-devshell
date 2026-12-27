import { Lexer, Marked, type Token, type Tokens, type TokenizerAndRendererExtension } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
import { highlightLines } from "../../lib/syntax.js";
import "../../styles/transcript.css";
import * as Ic from "../ui/Icons.js";
import { Btn, CopyButton } from "../ui/Primitives.js";

export interface MarkdownViewProps {
    text: string;
    streaming?: boolean;
    compact?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}
export interface ParsedFileRef {
    path: string;
    line?: number;
}

interface DetailsToken extends Tokens.Generic {
    type: "details";
    raw: string;
    defaultOpen: boolean;
    summaryTokens: Token[];
    tokens: Token[];
}

const detailsExtension: TokenizerAndRendererExtension = {
    name: "details",
    level: "block",
    start(src: string) {
        return src.search(/<details(?:\s[^>]*)?>/iu);
    },
    tokenizer(src: string): DetailsToken | undefined {
        const openMatch = /^<details(\s[^>]*)?>/iu.exec(src);
        if (!openMatch) return undefined;
        const defaultOpen = /\bopen\b/iu.test(openMatch[1] ?? "");
        const tagRe = /<details(?:\s[^>]*)?>|<\/details>/giu;
        tagRe.lastIndex = openMatch[0].length;
        let depth = 1;
        let endIdx = -1;
        let closeStart = -1;
        for (let m = tagRe.exec(src); m !== null; m = tagRe.exec(src)) {
            if (m[0].toLowerCase().startsWith("</")) {
                depth -= 1;
                if (depth === 0) {
                    closeStart = m.index;
                    endIdx = tagRe.lastIndex;
                    break;
                }
            } else {
                depth += 1;
            }
        }
        const raw = endIdx === -1 ? src : src.slice(0, endIdx);
        const inner = (
            closeStart === -1
                ? src.slice(openMatch[0].length)
                : src.slice(openMatch[0].length, closeStart)
        ).trim();
        const sm = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/iu.exec(inner);
        const summary = sm?.[1]?.trim() || "Details";
        const body = sm
            ? `${inner.slice(0, sm.index)}${inner.slice(sm.index + sm[0].length)}`.trim()
            : inner;
        return {
            type: "details",
            raw,
            defaultOpen,
            summaryTokens: this.lexer.inline(summary),
            tokens: body ? this.lexer.blockTokens(body) : [],
        };
    },
};

const markdownEngine = new Marked({ gfm: true, breaks: true }, markedCjkFriendly(), {
    extensions: [detailsExtension],
});

const MAX_LEXER_CACHE_ENTRIES = 300;
const MAX_LEXER_CACHE_KEY_CHARS = 100_000;
const markdownLexerCache = new Map<string, Token[]>();

function lexMarkdownCached(src: string, streaming: boolean): Token[] {
    if (!src.trim()) return [];
    const normalized = src.replace(/\r\n/gu, "\n");
    if (streaming || normalized.length > MAX_LEXER_CACHE_KEY_CHARS) {
        return markdownEngine.lexer(normalized);
    }
    const cached = markdownLexerCache.get(normalized);
    if (cached !== undefined) {
        markdownLexerCache.delete(normalized);
        markdownLexerCache.set(normalized, cached);
        return cached;
    }
    const tokens = markdownEngine.lexer(normalized);
    markdownLexerCache.set(normalized, tokens);
    if (markdownLexerCache.size > MAX_LEXER_CACHE_ENTRIES) {
        const oldest = markdownLexerCache.keys().next().value;
        if (oldest !== undefined) markdownLexerCache.delete(oldest);
    }
    return tokens;
}

const SHELL_LANGS = new Set(["sh", "bash", "zsh", "shell", "console"]);
const NUMERIC_CELL_RE =
    /^[+\-−±~$€£¥]?\d[\d,._]*(?:\s*(?:%|x|×|ms|s|m|h|k|K|M|G|B|KB|MB|GB|px|rem|em|tok(?:\/s)?))?(?:\s*\/\s*\d[\d,._]*)?$/u;
const FILE_EXTS = new Set(
    "ts tsx js jsx mjs cjs json jsonc css scss less html htm md mdx yml yaml toml sql sh bash zsh py rs go java kt swift c h cpp hpp rb php vue svelte astro xml svg txt env lock prisma graphql proto ini cfg conf".split(
        " ",
    ),
);
const EXTLESS_FILES = new Set(
    "dockerfile makefile readme license .gitignore .env .npmrc .prettierrc .eslintrc".split(" "),
);
const TECH_NAMES = new Set(
    "node.js next.js vue.js react.js three.js express.js bun.js deno.js nuxt.js ember.js d3.js chart.js".split(
        " ",
    ),
);

const isSafeProto = (u: string, allowMailto: boolean): boolean => {
    try {
        const p = new URL(u).protocol;
        return p === "https:" || p === "http:" || (allowMailto && p === "mailto:");
    } catch {
        return false;
    }
};
const isSafeHref = (url: string): boolean => {
    const t = url.trim();
    return (
        Boolean(t) &&
        (t.startsWith("#")
            ? t.length > 1
            : /^(?:https?:\/\/|mailto:)/iu.test(t) && isSafeProto(t, true))
    );
};
export const isSafeImageSrc = (url: string): boolean => {
    const t = url.trim();
    if (!t || /^(?:javascript|vbscript):/iu.test(t)) return false;
    if (t.startsWith("/") && !t.startsWith("//")) return true;
    if (/^data:/iu.test(t))
        return /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/iu.test(
            t,
        );
    return /^https?:\/\//iu.test(t) && isSafeProto(t, false);
};

function extractShellCmd(content: string, lang: string): string {
    const t = content.trim();
    if (lang.trim().toLowerCase() !== "console") return t;
    const ne = t.split("\n").filter((l) => l.trim());
    return ne.length && ne.every((l) => /^\s*\$\s+/u.test(l))
        ? ne.map((l) => l.replace(/^\s*\$\s+/u, "")).join("\n")
        : t;
}

function isSafeRunnable(cmd: string): boolean {
    if (!cmd.trim() || /(?:^|[^\\])(?:\\\\)*\\\s*$/u.test(cmd)) return false;
    for (let i = 0; i < cmd.length; i += 1) {
        const c = cmd.charCodeAt(i);
        if (
            c <= 0x08 ||
            (c >= 0x0b && c <= 0x1f) ||
            c === 0x7f ||
            (c >= 0x202a && c <= 0x202e) ||
            (c >= 0x2066 && c <= 0x2069)
        )
            return false;
    }
    return true;
}

function safeDecodeUriComponent(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function hasControlChars(s: string): boolean {
    for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c <= 0x1f || c === 0x7f) return true;
    }
    return false;
}

export function parseWorkspaceFileRef(raw: string): ParsedFileRef | null {
    const t = raw.trim();
    if (/^file:\/\//iu.test(t)) {
        if (t.length > 1024 || hasControlChars(t)) return null;
        let rawBody = t.replace(/^file:\/\/(?:localhost(?=\/))?/iu, "");
        let line: number | undefined;
        const hashIdx = rawBody.indexOf("#");
        if (hashIdx !== -1) {
            const frag = rawBody.slice(hashIdx + 1);
            const lm = /^L(\d+)(?:-L?\d+)?$/iu.exec(frag);
            if (lm) {
                const n = Number.parseInt(lm[1], 10);
                if (n > 0) line = n;
            }
            rawBody = rawBody.slice(0, hashIdx);
        }
        const queryIdx = rawBody.indexOf("?");
        if (queryIdx !== -1) rawBody = rawBody.slice(0, queryIdx);
        let p = safeDecodeUriComponent(rawBody).replace(/\\/gu, "/");
        if (line === undefined) {
            const cm = /:(\d+)(?::\d+)?$/u.exec(p);
            if (cm) {
                const n = Number.parseInt(cm[1], 10);
                if (n > 0) {
                    line = n;
                    p = p.slice(0, cm.index);
                }
            }
        }
        if (/^\/[A-Za-z]:\//u.test(p)) p = p.slice(1);
        if (!p || p.endsWith("/") || hasControlChars(p)) return null;
        const slash = p.lastIndexOf("/");
        const name = slash === -1 ? p : p.slice(slash + 1);
        return name ? { path: p, line } : null;
    }
    if (
        t.length < 3 ||
        t.length > 260 ||
        /[\s"'`\\|&;$*?<>()[\]{}]/u.test(t) ||
        t.includes("://") ||
        t.startsWith("//") ||
        /^(?:https?|mailto|javascript|vbscript|data|ws|wss):/iu.test(t)
    )
        return null;
    let p = t;
    let line: number | undefined;
    const cm = /:(\d+)(?::\d+)?$/u.exec(p) ?? /#L(\d+)(?:-L?\d+)?$/iu.exec(p);
    if (cm) {
        const n = Number.parseInt(cm[1], 10);
        if (n > 0) {
            line = n;
            p = p.slice(0, cm.index);
        }
    }
    if (!p || p.endsWith("/") || /^v?\d+(?:\.\d+)+$/iu.test(p)) return null;
    const slash = p.lastIndexOf("/");
    const name = slash === -1 ? p : p.slice(slash + 1);
    const low = name.toLowerCase();
    if (!name) return null;
    const dot = name.lastIndexOf(".");
    if (slash !== -1) {
        if (!/^(?:\.{1,2}\/|\/)?(?:@?[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/u.test(p)) return null;
        return (dot > 0 &&
            dot < name.length - 1 &&
            /^[A-Za-z][A-Za-z0-9]{0,9}$/u.test(name.slice(dot + 1))) ||
            EXTLESS_FILES.has(low)
            ? { path: p, line }
            : null;
    }
    if (TECH_NAMES.has(p.toLowerCase())) return null;
    if (EXTLESS_FILES.has(low)) return { path: p, line };
    return dot > 0 && dot < name.length - 1 && FILE_EXTS.has(name.slice(dot + 1).toLowerCase())
        ? { path: p, line }
        : null;
}

function renderTaskCheckbox(cb: Tokens.Checkbox, key: string): ReactNode {
    return (
        <input
            key={key}
            type="checkbox"
            className="md-task-checkbox"
            checked={cb.checked}
            readOnly
            disabled
        />
    );
}

function stripInlineMarkdownMarkers(raw: string): string {
    return raw.replace(/\*\*|__|~~|[`*_]/gu, "").trim();
}

function renderInlineTokens(
    tokens: readonly Token[] | undefined,
    prefix: string,
    onOpenFile?: (p: string, l?: number) => void,
): ReactNode[] {
    if (!tokens?.length) return [];
    const nodes: ReactNode[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        const key = `${prefix}-${i}`;
        switch (tok.type) {
            case "text": {
                const t = tok as Tokens.Text;
                if (t.tokens?.length) {
                    nodes.push(
                        <Fragment key={key}>
                            {renderInlineTokens(t.tokens, key, onOpenFile)}
                        </Fragment>,
                    );
                } else {
                    nodes.push(t.text);
                }
                break;
            }
            case "escape":
                nodes.push((tok as Tokens.Escape).text);
                break;
            case "br":
                nodes.push(<br key={key} />);
                break;
            case "checkbox":
                nodes.push(renderTaskCheckbox(tok as Tokens.Checkbox, key));
                break;
            case "codespan": {
                const code = (tok as Tokens.Codespan).text;
                const ref = onOpenFile ? parseWorkspaceFileRef(code) : null;
                nodes.push(
                    ref && onOpenFile ? (
                        <button
                            key={key}
                            type="button"
                            className="md-file-chip"
                            dir="ltr"
                            title={
                                ref.line
                                    ? `Open ${ref.path} at line ${ref.line}`
                                    : `Open ${ref.path}`
                            }
                            onClick={() => onOpenFile(ref.path, ref.line)}
                        >
                            <Ic.FileIcon size={11} className="md-file-chip-icon" />
                            <code className="md-inline-code md-file-chip-code">{code}</code>
                        </button>
                    ) : (
                        <code key={key} className="md-inline-code" dir="ltr">
                            {code}
                        </code>
                    ),
                );
                break;
            }
            case "strong":
                nodes.push(
                    <strong key={key}>
                        {renderInlineTokens((tok as Tokens.Strong).tokens, `${key}-b`, onOpenFile)}
                    </strong>,
                );
                break;
            case "em":
                nodes.push(
                    <em key={key}>
                        {renderInlineTokens((tok as Tokens.Em).tokens, `${key}-i`, onOpenFile)}
                    </em>,
                );
                break;
            case "del":
                nodes.push(
                    <del key={key}>
                        {renderInlineTokens((tok as Tokens.Del).tokens, `${key}-d`, onOpenFile)}
                    </del>,
                );
                break;
            case "image": {
                const img = tok as Tokens.Image;
                nodes.push(
                    isSafeImageSrc(img.href) ? (
                        <img
                            key={key}
                            src={img.href}
                            alt={img.text}
                            title={img.title || undefined}
                            className="md-image"
                            loading="lazy"
                        />
                    ) : (
                        img.text || img.raw
                    ),
                );
                break;
            }
            case "link": {
                const lnk = tok as Tokens.Link;
                const ref = onOpenFile ? parseWorkspaceFileRef(lnk.href) : null;
                const children = lnk.tokens?.length
                    ? renderInlineTokens(lnk.tokens, `${key}-l`, undefined)
                    : lnk.text;
                if (ref && onOpenFile) {
                    nodes.push(
                        <button
                            key={key}
                            type="button"
                            className="md-file-chip"
                            dir="ltr"
                            title={
                                ref.line
                                    ? `Open ${ref.path} at line ${ref.line}`
                                    : `Open ${ref.path}`
                            }
                            onClick={() => onOpenFile(ref.path, ref.line)}
                        >
                            <Ic.FileIcon size={11} className="md-file-chip-icon" />
                            <span className="md-file-chip-code">{children}</span>
                        </button>,
                    );
                } else if (isSafeHref(lnk.href)) {
                    nodes.push(
                        <a
                            key={key}
                            href={lnk.href}
                            title={lnk.title || undefined}
                            target="_blank"
                            rel="noreferrer noopener"
                        >
                            {children}
                        </a>,
                    );
                } else {
                    nodes.push(lnk.raw);
                }
                break;
            }
            default:
                if ("raw" in tok && typeof tok.raw === "string") nodes.push(tok.raw);
                break;
        }
    }
    return nodes;
}

export function renderMarkdownInline(
    text: string,
    prefix = "md-in",
    onOpenFile?: (path: string, line?: number) => void,
): ReactNode[] {
    if (!text) return [];
    const lexer = new Lexer(markdownEngine.defaults);
    return renderInlineTokens(lexer.inlineTokens(text), prefix, onOpenFile);
}

export function HighlightedCode({ content, lang }: { content: string; lang: string }) {
    const lines = useMemo(() => highlightLines(content, lang), [content, lang]);
    return (
        <>
            {lines.map((tokens, li) => (
                <Fragment key={li}>
                    {li > 0 ? "\n" : null}
                    {tokens.map((tok, ti) =>
                        tok.kind === "plain" ? (
                            <Fragment key={ti}>{tok.value}</Fragment>
                        ) : (
                            <span key={ti} className={`tok-${tok.kind}`}>
                                {tok.value}
                            </span>
                        ),
                    )}
                </Fragment>
            ))}
        </>
    );
}

function CodeBlock({
    lang,
    content,
    streaming = false,
    unclosed = false,
    onRunCommand,
}: {
    lang: string;
    content: string;
    streaming?: boolean;
    unclosed?: boolean;
    onRunCommand?: (cmd: string) => void;
}) {
    const { t } = useI18n();
    const [wrap, setWrap] = useState(false);
    const normLang = lang.trim().toLowerCase();
    const isShell = SHELL_LANGS.has(normLang);
    const cmd = isShell ? extractShellCmd(content, lang) : "";
    const safe = isSafeRunnable(cmd);
    const runDisabled = streaming || unclosed || !safe;
    return (
        <div className="md-code-block" dir="ltr">
            <div className="md-code-header">
                <span className="md-code-header-left">
                    <span className="md-code-lang mono">{lang || "text"}</span>
                </span>
                <div className="md-code-actions">
                    {onRunCommand && isShell && cmd && (
                        <Btn
                            variant="ghost"
                            className="md-code-action-btn md-code-action-btn--run"
                            disabled={runDisabled}
                            aria-label={t("Run in terminal")}
                            title={
                                streaming || unclosed
                                    ? "Wait for command to finish streaming"
                                    : !safe
                                      ? "Command contains unsafe control characters or incomplete continuation"
                                      : t("Run in terminal")
                            }
                            icon={<Ic.PlayIcon size={11} />}
                            onClick={() => !runDisabled && onRunCommand(cmd)}
                        >
                            {t("Run")}
                        </Btn>
                    )}
                    <Btn
                        variant="ghost"
                        className={`md-code-action-btn${wrap ? " md-code-action-btn--active" : ""}`}
                        aria-pressed={wrap}
                        aria-label={wrap ? t("Disable line wrap") : t("Enable line wrap")}
                        icon={<Ic.WrapTextIcon size={12} />}
                        onClick={() => setWrap((p) => !p)}
                    >
                        {t("Wrap")}
                    </Btn>
                    <CopyButton
                        text={content}
                        label={t("Copy")}
                        copiedLabel={t("Copied")}
                        ariaLabel={t("Copy code")}
                        copiedAriaLabel={t("Copied code")}
                        iconSize={12}
                        className="md-code-copy-btn md-code-action-btn"
                    />
                </div>
            </div>
            <pre className={`md-code-pre${wrap ? " md-code-pre--wrap" : ""}`}>
                <code>
                    <HighlightedCode content={content} lang={lang} />
                </code>
            </pre>
        </div>
    );
}

function isUnclosedFence(tok: Tokens.Code): boolean {
    if (tok.codeBlockStyle === "indented") return false;
    const raw = tok.raw.trimEnd();
    const fence = /^([`~]{3,})/u.exec(raw.trimStart())?.[1];
    if (!fence) return false;
    const nl = raw.indexOf("\n");
    if (nl === -1) return true;
    const lastLine = raw.slice(raw.lastIndexOf("\n") + 1).trim();
    return !(lastLine.length >= fence.length && [...lastLine].every((ch) => ch === fence[0]));
}

function renderBlockToken(
    tok: Token,
    key: string,
    streaming: boolean,
    onOpenFile?: (p: string, l?: number) => void,
    onRunCommand?: (c: string) => void,
): ReactNode {
    switch (tok.type) {
        case "space":
            return null;
        case "code": {
            const c = tok as Tokens.Code;
            return (
                <CodeBlock
                    key={key}
                    lang={c.lang ?? ""}
                    content={c.text}
                    streaming={streaming}
                    unclosed={isUnclosedFence(c)}
                    onRunCommand={onRunCommand}
                />
            );
        }
        case "details": {
            const d = tok as DetailsToken;
            return (
                <details key={key} className="md-details" open={d.defaultOpen}>
                    <summary className="md-details-summary">
                        {renderInlineTokens(d.summaryTokens, `${key}-s`, onOpenFile)}
                    </summary>
                    {d.tokens.length > 0 && (
                        <div className="md-details-body">
                            {d.tokens.map((child, ci) =>
                                renderBlockToken(
                                    child,
                                    `${key}-b-${ci}`,
                                    streaming,
                                    onOpenFile,
                                    onRunCommand,
                                ),
                            )}
                        </div>
                    )}
                </details>
            );
        }
        case "heading": {
            const h = tok as Tokens.Heading;
            const Tag = `h${Math.min(6, Math.max(1, h.depth))}` as
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
            return <Tag key={key}>{renderInlineTokens(h.tokens, `${key}-h`, onOpenFile)}</Tag>;
        }
        case "hr":
            return <hr key={key} />;
        case "table": {
            const tb = tok as Tokens.Table;
            return (
                <div key={key} className="md-table-wrap">
                    <table className="md-table">
                        <thead>
                            <tr>
                                {tb.header.map((cell, hi) => (
                                    <th
                                        key={hi}
                                        style={
                                            tb.align[hi]
                                                ? {
                                                      textAlign: tb.align[hi] as
                                                          "left" | "center" | "right",
                                                  }
                                                : undefined
                                        }
                                    >
                                        {renderInlineTokens(
                                            cell.tokens,
                                            `${key}-th-${hi}`,
                                            onOpenFile,
                                        )}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {tb.rows.map((row, ri) => (
                                <tr key={ri}>
                                    {row.map((cell, ci) => {
                                        const align = tb.align[ci];
                                        const isNum =
                                            align === "right" ||
                                            NUMERIC_CELL_RE.test(
                                                stripInlineMarkdownMarkers(cell.text),
                                            );
                                        return (
                                            <td
                                                key={ci}
                                                className={isNum ? "md-td--num" : undefined}
                                                style={
                                                    align
                                                        ? {
                                                              textAlign: align as
                                                                  "left" | "center" | "right",
                                                          }
                                                        : undefined
                                                }
                                            >
                                                {renderInlineTokens(
                                                    cell.tokens,
                                                    `${key}-td-${ri}-${ci}`,
                                                    onOpenFile,
                                                )}
                                            </td>
                                        );
                                    })}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        }
        case "blockquote": {
            const q = tok as Tokens.Blockquote;
            return (
                <blockquote key={key}>
                    {q.tokens.map((child, ci) =>
                        renderBlockToken(
                            child,
                            `${key}-q-${ci}`,
                            streaming,
                            onOpenFile,
                            onRunCommand,
                        ),
                    )}
                </blockquote>
            );
        }
        case "list": {
            const list = tok as Tokens.List;
            const Tag = list.ordered ? "ol" : "ul";
            const start =
                list.ordered && typeof list.start === "number" && list.start !== 1
                    ? list.start
                    : undefined;
            const isTaskList = !list.ordered && list.items.some((item) => item.task);
            return (
                <Tag key={key} start={start} className={isTaskList ? "md-task-list" : undefined}>
                    {list.items.map((item, li) => (
                        <li key={li} className={item.task ? "md-task-item" : undefined}>
                            {item.tokens.map((child, ci) =>
                                renderBlockToken(
                                    child,
                                    `${key}-li-${li}-${ci}`,
                                    streaming,
                                    onOpenFile,
                                    onRunCommand,
                                ),
                            )}
                        </li>
                    ))}
                </Tag>
            );
        }
        case "checkbox":
            return renderTaskCheckbox(tok as Tokens.Checkbox, key);
        case "paragraph": {
            const p = tok as Tokens.Paragraph;
            return <p key={key}>{renderInlineTokens(p.tokens, `${key}-p`, onOpenFile)}</p>;
        }
        case "text": {
            const t = tok as Tokens.Text;
            return (
                <Fragment key={key}>
                    {t.tokens?.length
                        ? renderInlineTokens(t.tokens, `${key}-t`, onOpenFile)
                        : t.text}
                </Fragment>
            );
        }
        case "html": {
            const raw = (tok as Tokens.HTML).raw.trim();
            return raw ? <p key={key}>{raw}</p> : null;
        }
        default:
            return "raw" in tok && typeof tok.raw === "string" && tok.raw.trim() ? (
                <p key={key}>{tok.raw}</p>
            ) : null;
    }
}

const MdTokenBlock = memo(
    function MdTokenBlock({
        token,
        prefix,
        streaming,
        onOpenFile,
        onRunCommand,
    }: {
        token: Token;
        raw: string;
        prefix: string;
        streaming: boolean;
        onOpenFile?: (p: string, l?: number) => void;
        onRunCommand?: (c: string) => void;
    }) {
        return <>{renderBlockToken(token, prefix, streaming, onOpenFile, onRunCommand)}</>;
    },
    (prev, next) =>
        prev.raw === next.raw &&
        prev.prefix === next.prefix &&
        prev.streaming === next.streaming &&
        prev.onOpenFile === next.onOpenFile &&
        prev.onRunCommand === next.onRunCommand,
);

export const MarkdownView = memo(function MarkdownView({
    text,
    streaming = false,
    compact = false,
    onOpenFile,
    onRunCommand,
}: MarkdownViewProps) {
    const tokens = useMemo(() => lexMarkdownCached(text, streaming), [text, streaming]);
    return (
        <div
            className={`md-content${compact ? " md-content--compact" : ""}`}
            data-streaming={streaming ? "true" : undefined}
            dir="auto"
        >
            {tokens.map((tok, i) => (
                <MdTokenBlock
                    key={`tok-${i}`}
                    token={tok}
                    raw={tok.raw}
                    prefix={`md-${i}`}
                    streaming={streaming}
                    onOpenFile={onOpenFile}
                    onRunCommand={onRunCommand}
                />
            ))}
        </div>
    );
});
