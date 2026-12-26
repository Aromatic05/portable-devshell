import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
import { tokenizeLine } from "../../lib/syntax.js";
import "../../styles/transcript.css";
import * as Ic from "../ui/Icons.js";
import { Btn, useCopyFeedback } from "../ui/Primitives.js";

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

type MdBlock =
    | { kind: "code"; lang: string; content: string; unclosed?: boolean }
    | { kind: "details"; summary: string; body: string; defaultOpen: boolean }
    | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
    | { kind: "blockquote" | "ul" | "ol" | "paragraph"; lines: string[] }
    | { kind: "table"; headers: string[]; rows: string[][] }
    | { kind: "hr" };

const SHELL_LANGS = new Set(["sh", "bash", "zsh", "shell", "console"]);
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
const isSafeImageSrc = (url: string): boolean => {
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

export function parseWorkspaceFileRef(raw: string): ParsedFileRef | null {
    const t = raw.trim();
    if (/^file:\/\//iu.test(t)) {
        if (t.length > 1024 || /[\r\n\t\x00-\x1f\x7f]/u.test(t)) return null;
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
        if (!p || p.endsWith("/") || /[\x00-\x1f\x7f]/u.test(p)) return null;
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

function renderInline(
    text: string,
    prefix: string,
    onOpenFile?: (p: string, l?: number) => void,
    depth = 0,
): ReactNode[] {
    const nodes: ReactNode[] = [];
    const rx =
        /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\))/gu;
    let last = 0,
        idx = 0;
    for (let m = rx.exec(text); m !== null; m = rx.exec(text)) {
        if (m.index > last) nodes.push(text.slice(last, m.index));
        const full = m[0],
            key = `${prefix}-${idx++}`;
        const rec = (s: string, suf: string, fn = onOpenFile) =>
            depth < 4 ? renderInline(s, `${key}-${suf}`, fn, depth + 1) : s;
        if (full.startsWith("`") && full.endsWith("`")) {
            const code = full.slice(1, -1);
            const ref = onOpenFile ? parseWorkspaceFileRef(code) : null;
            nodes.push(
                ref && onOpenFile ? (
                    <button
                        key={key}
                        type="button"
                        className="md-file-chip"
                        dir="ltr"
                        title={
                            ref.line ? `Open ${ref.path} at line ${ref.line}` : `Open ${ref.path}`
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
        } else if (full.startsWith("**"))
            nodes.push(<strong key={key}>{rec(full.slice(2, -2), "b")}</strong>);
        else if (full.startsWith("~~"))
            nodes.push(<del key={key}>{rec(full.slice(2, -2), "d")}</del>);
        else if (full.startsWith("*")) nodes.push(<em key={key}>{rec(full.slice(1, -1), "i")}</em>);
        else if (full.startsWith("![") && m[3] !== undefined)
            nodes.push(
                isSafeImageSrc(m[3]) ? (
                    <img
                        key={key}
                        src={m[3]}
                        alt={m[2] ?? ""}
                        className="md-image"
                        loading="lazy"
                    />
                ) : (
                    m[2] || full
                ),
            );
        else if (m[4] !== undefined && m[5] !== undefined) {
            const ref = onOpenFile ? parseWorkspaceFileRef(m[5]) : null;
            if (ref && onOpenFile)
                nodes.push(
                    <button
                        key={key}
                        type="button"
                        className="md-file-chip"
                        dir="ltr"
                        title={
                            ref.line ? `Open ${ref.path} at line ${ref.line}` : `Open ${ref.path}`
                        }
                        onClick={() => onOpenFile(ref.path, ref.line)}
                    >
                        <Ic.FileIcon size={11} className="md-file-chip-icon" />
                        <span className="md-file-chip-code">{rec(m[4], "fl", undefined)}</span>
                    </button>,
                );
            else if (isSafeHref(m[5]))
                nodes.push(
                    <a key={key} href={m[5]} target="_blank" rel="noreferrer noopener">
                        {rec(m[4], "a", undefined)}
                    </a>,
                );
            else nodes.push(full);
        } else nodes.push(full);
        last = rx.lastIndex;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return nodes;
}

const splitRow = (l: string): string[] =>
    l
        .trim()
        .replace(/^\||\|$/gu, "")
        .split("|")
        .map((c) => c.trim());
const isTableSep = (l: string): boolean => {
    const t = l.trim();
    if (!t.includes("|") && !t.includes("-")) return false;
    const cells = splitRow(t);
    return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/u.test(c));
};

function splitChunks(source: string): string[] {
    const norm = source.replace(/\r\n/g, "\n");
    if (!norm.trim()) return [];
    const chunks: string[] = [];
    let cur: string[] = [],
        fence = false,
        dDepth = 0;
    const flush = () => {
        if (cur.length) {
            chunks.push(cur.join("\n"));
            cur = [];
        }
    };
    for (const line of norm.split("\n")) {
        const t = line.trim();
        if (!fence) {
            if (/^```/u.test(t)) {
                if (!dDepth) flush();
                fence = true;
                cur.push(line);
                continue;
            }
            const opens = t.match(/<details(?:\s[^>]*)?>/giu)?.length ?? 0;
            const closes = t.match(/<\/details>/giu)?.length ?? 0;
            if (!dDepth && !t) {
                flush();
                continue;
            }
            if (!dDepth && /^#{1,6}\s+/u.test(line)) {
                flush();
                chunks.push(line);
                continue;
            }
            if (!dDepth && opens) flush();
            cur.push(line);
            dDepth = Math.max(0, dDepth + opens - closes);
            if (!dDepth && closes) flush();
        } else {
            cur.push(line);
            if (/^```\s*$/u.test(t)) {
                fence = false;
                if (!dDepth) flush();
            }
        }
    }
    flush();
    return chunks;
}

function parseDetails(
    lines: readonly string[],
    start: number,
): { block: Extract<MdBlock, { kind: "details" }>; next: number } {
    const first = lines[start].trim();
    const m = /^<details(\s[^>]*)?>/iu.exec(first);
    const defaultOpen = /\bopen\b/iu.test(m?.[1] ?? "");
    const after = first.slice(m?.[0].length ?? 0);
    const bodyLines: string[] = [];
    let i = start + 1;
    const c0 = after.search(/<\/details>/iu);
    if (c0 !== -1) bodyLines.push(after.slice(0, c0));
    else {
        if (after) bodyLines.push(after);
        for (let depth = 1; i < lines.length && depth > 0; i += 1) {
            const raw = lines[i];
            const o = raw.match(/<details(?:\s[^>]*)?>/giu)?.length ?? 0;
            const c = raw.match(/<\/details>/giu)?.length ?? 0;
            if (depth + o - c <= 0) {
                const pos = raw.search(/<\/details>/iu);
                if (pos > 0) bodyLines.push(raw.slice(0, pos));
                depth = 0;
            } else {
                depth += o - c;
                bodyLines.push(raw);
            }
        }
    }
    const raw = bodyLines.join("\n").trim();
    const sm = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/iu.exec(raw);
    return {
        block: {
            kind: "details",
            summary: sm?.[1].trim() || "Details",
            body: sm
                ? `${raw.slice(0, sm.index)}${raw.slice(sm.index + sm[0].length)}`.trim()
                : raw,
            defaultOpen,
        },
        next: i,
    };
}

function parseBlocks(source: string): MdBlock[] {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const blocks: MdBlock[] = [];
    for (let i = 0; i < lines.length;) {
        const l = lines[i],
            t = l.trim();
        if (!t) {
            i += 1;
            continue;
        }
        const fm = /^```([A-Za-z0-9._+-]*)\s*$/u.exec(t);
        if (fm) {
            const code: string[] = [];
            i += 1;
            while (i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i++]);
            const closed = i < lines.length;
            if (closed) i += 1;
            blocks.push({
                kind: "code",
                lang: fm[1] ?? "",
                content: code.join("\n"),
                unclosed: !closed,
            });
            continue;
        }
        if (/^<details(?:\s[^>]*)?>/iu.test(t)) {
            const r = parseDetails(lines, i);
            blocks.push(r.block);
            i = r.next;
            continue;
        }
        const hm = /^(#{1,6})\s+(.+)$/u.exec(l);
        if (hm) {
            blocks.push({
                kind: "heading",
                level: Math.min(6, hm[1].length) as 1 | 2 | 3 | 4 | 5 | 6,
                text: hm[2].trim(),
            });
            i += 1;
            continue;
        }
        if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(t)) {
            blocks.push({ kind: "hr" });
            i += 1;
            continue;
        }
        if (l.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
            const headers = splitRow(l),
                rows: string[][] = [];
            i += 2;
            while (i < lines.length && lines[i].trim() && lines[i].includes("|"))
                rows.push(splitRow(lines[i++]));
            blocks.push({ kind: "table", headers, rows });
            continue;
        }
        if (l.startsWith(">")) {
            const q: string[] = [];
            while (i < lines.length && lines[i].startsWith(">"))
                q.push(lines[i++].replace(/^>\s?/u, ""));
            blocks.push({ kind: "blockquote", lines: q });
            continue;
        }
        if (/^\s*[-*+]\s+/u.test(l)) {
            const ul: string[] = [];
            while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i]))
                ul.push(lines[i++].replace(/^\s*[-*+]\s+/u, ""));
            blocks.push({ kind: "ul", lines: ul });
            continue;
        }
        if (/^\s*\d+\.\s+/u.test(l)) {
            const ol: string[] = [];
            while (i < lines.length && /^\s*\d+\.\s+/u.test(lines[i]))
                ol.push(lines[i++].replace(/^\s*\d+\.\s+/u, ""));
            blocks.push({ kind: "ol", lines: ol });
            continue;
        }
        const para: string[] = [];
        while (
            i < lines.length &&
            lines[i].trim() &&
            !/^```|^<details(?:\s[^>]*)?>|^(?:-{3,}|\*{3,}|_{3,})$/iu.test(lines[i].trim()) &&
            !/^#{1,6}\s+|^>|^\s*(?:[-*+]|\d+\.)\s+/u.test(lines[i]) &&
            !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
        )
            para.push(lines[i++]);
        blocks.push({ kind: "paragraph", lines: para });
    }
    return blocks;
}

export function HighlightedCode({ content, lang }: { content: string; lang: string }) {
    const lines = useMemo(() => content.split("\n"), [content]);
    return (
        <>
            {lines.map((line, li) => (
                <Fragment key={li}>
                    {li > 0 ? "\n" : null}
                    {tokenizeLine(line, lang).map((tok, ti) =>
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

const MERMAID_TYPES: ReadonlyArray<[string, string]> = [
    ["flowchart", "Flowchart"],
    ["graph", "Flowchart"],
    ["sequencediagram", "Sequence"],
    ["statediagram", "State"],
    ["classdiagram", "Class"],
    ["erdiagram", "ER Diagram"],
    ["xychart", "XY Chart"],
    ["gantt", "Gantt"],
    ["pie", "Pie Chart"],
    ["mindmap", "Mindmap"],
];

function parseMermaid(src: string) {
    const lines = src
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("%%"));
    const h = (lines[0] ?? "").toLowerCase();
    const type = MERMAID_TYPES.find(([p]) => h.startsWith(p))?.[1] ?? "Diagram";
    const labels = new Map<string, string>(),
        participants: string[] = [],
        edges: Array<{ from: string; to: string; label?: string }> = [];
    const clean = (raw: string) => {
        const m =
            /^[A-Za-z0-9_.-]+\s*(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\)|\{"([^"]+)"\}|\{([^}]+)\})$/u.exec(
                raw.trim(),
            );
        return m
            ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? raw)
                  .replace(/<br\s*\/?>/giu, " / ")
                  .trim()
            : raw.trim().replace(/^["']|["']$/gu, "");
    };
    for (const l of lines.slice(1)) {
        if (type === "Sequence") {
            const pm = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/iu.exec(l);
            if (pm) {
                const lbl = (pm[2] ?? pm[1]).trim();
                labels.set(pm[1], lbl);
                if (!participants.includes(lbl)) participants.push(lbl);
                continue;
            }
            const sm =
                /^([A-Za-z0-9_.-]+)\s*(?:->>|-->>|->|-->|-x|--x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.+)$/u.exec(
                    l,
                );
            if (sm) {
                const from = labels.get(sm[1]) ?? sm[1],
                    to = labels.get(sm[2]) ?? sm[2];
                if (!participants.includes(from)) participants.push(from);
                if (!participants.includes(to)) participants.push(to);
                edges.push({ from, to, label: sm[3].trim() });
            }
        } else if (type === "Flowchart" || type === "State") {
            const em =
                /^(.+?)\s*(?:-->|-.->|===>|==>|--)\s*\|([^|]+)\|\s*(.+)$/u.exec(l) ??
                /^(.+?)\s*(?:-->|-.->|==>)\s*(.+)$/u.exec(l);
            if (em) {
                const hasLbl = em.length === 4,
                    fRaw = em[1].trim(),
                    tRaw = (hasLbl ? em[3] : em[2]).trim();
                const fId = /^([A-Za-z0-9_.-]+)/u.exec(fRaw)?.[1],
                    tId = /^([A-Za-z0-9_.-]+)/u.exec(tRaw)?.[1];
                const fLbl = clean(fRaw),
                    tLbl = clean(tRaw);
                if (fId && fLbl !== fId) labels.set(fId, fLbl);
                if (tId && tLbl !== tId) labels.set(tId, tLbl);
                edges.push({
                    from: fId ? (labels.get(fId) ?? fLbl) : fLbl,
                    to: tId ? (labels.get(tId) ?? tLbl) : tLbl,
                    label: hasLbl ? em[2].trim() : undefined,
                });
            } else {
                const nm =
                    /^([A-Za-z0-9_.-]+)\s*(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\))$/u.exec(
                        l,
                    );
                if (nm) labels.set(nm[1], clean(l));
            }
        }
    }
    return { type, participants, edges };
}

function MermaidBlock({ content }: { content: string }) {
    const { t } = useI18n();
    const [showRaw, setShowRaw] = useState(false);
    const { copied, copy } = useCopyFeedback();
    const parsed = useMemo(() => parseMermaid(content), [content]);
    const hasPreview = parsed.edges.length > 0 || parsed.participants.length > 0;
    return (
        <div className="md-mermaid-card" dir="ltr">
            <div className="md-mermaid-header">
                <span className="md-mermaid-title">
                    <svg
                        width={13}
                        height={13}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1.75}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <rect x="3" y="4" width="7" height="5" rx="1" />
                        <rect x="14" y="15" width="7" height="5" rx="1" />
                        <rect x="14" y="4" width="7" height="5" rx="1" />
                        <path d="M10 6.5H14M6.5 9V17.5H14" />
                    </svg>
                    <span className="mono">mermaid</span>
                    <span className="md-mermaid-type-badge">{parsed.type}</span>
                </span>
                <div className="md-code-actions">
                    {hasPreview && (
                        <Btn
                            variant="ghost"
                            className={`md-code-action-btn${showRaw ? " md-code-action-btn--active" : ""}`}
                            aria-pressed={showRaw}
                            onClick={() => setShowRaw((p) => !p)}
                        >
                            {showRaw ? t("Preview") : t("Raw")}
                        </Btn>
                    )}
                    <Btn
                        variant="ghost"
                        className="md-code-copy-btn md-code-action-btn"
                        aria-label={copied ? "Copied Mermaid diagram" : "Copy Mermaid diagram"}
                        icon={copied ? <Ic.CheckIcon size={12} /> : <Ic.CopyIcon size={12} />}
                        onClick={() => copy(content)}
                    >
                        {copied ? t("Copied") : t("Copy")}
                    </Btn>
                </div>
            </div>
            {showRaw ? (
                <pre className="md-code-pre">
                    <code>
                        <HighlightedCode content={content} lang="mermaid" />
                    </code>
                </pre>
            ) : (
                <div className="md-mermaid-body">
                    {hasPreview ? (
                        <>
                            {parsed.participants.length > 0 && (
                                <div className="md-mermaid-participants">
                                    {parsed.participants.map((p) => (
                                        <span key={p} className="md-mermaid-participant">
                                            {p}
                                        </span>
                                    ))}
                                </div>
                            )}
                            <div className="md-mermaid-flow">
                                {parsed.edges.map((e, i) => (
                                    <div
                                        key={`${e.from}-${e.to}-${i}`}
                                        className="md-mermaid-edge-row"
                                    >
                                        <span className="md-mermaid-node">{e.from}</span>
                                        <span className="md-mermaid-arrow-wrap" aria-hidden="true">
                                            {e.label && (
                                                <span className="md-mermaid-edge-label">
                                                    {e.label}
                                                </span>
                                            )}
                                            <span>→</span>
                                        </span>
                                        <span className="md-mermaid-node">{e.to}</span>
                                    </div>
                                ))}
                            </div>
                        </>
                    ) : (
                        <pre className="md-mermaid-fallback-pre">{content}</pre>
                    )}
                </div>
            )}
        </div>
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
    const { copied, copy } = useCopyFeedback();
    const [wrap, setWrap] = useState(false);
    if (lang.trim().toLowerCase() === "mermaid") return <MermaidBlock content={content} />;
    const isShell = SHELL_LANGS.has(lang.trim().toLowerCase());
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
                        icon={
                            <svg
                                width={12}
                                height={12}
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={1.75}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                            >
                                <path d="M3 6H21M3 12H18A3 3 0 0 1 18 18H13M15 15L12 18L15 21M3 18H9" />
                            </svg>
                        }
                        onClick={() => setWrap((p) => !p)}
                    >
                        {t("Wrap")}
                    </Btn>
                    <Btn
                        variant="ghost"
                        className="md-code-copy-btn md-code-action-btn"
                        aria-label={copied ? t("Copied code") : t("Copy code")}
                        icon={copied ? <Ic.CheckIcon size={12} /> : <Ic.CopyIcon size={12} />}
                        onClick={() => copy(content)}
                    >
                        {copied ? t("Copied") : t("Copy")}
                    </Btn>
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

function renderBlocks(
    source: string,
    prefix: string,
    streaming: boolean,
    onOpenFile?: (p: string, l?: number) => void,
    onRunCommand?: (c: string) => void,
): ReactNode[] {
    return parseBlocks(source).map((b, i) => {
        const k = `${prefix}-${i}`;
        if (b.kind === "code")
            return (
                <CodeBlock
                    key={k}
                    lang={b.lang}
                    content={b.content}
                    streaming={streaming}
                    unclosed={Boolean(b.unclosed)}
                    onRunCommand={onRunCommand}
                />
            );
        if (b.kind === "details")
            return (
                <details key={k} className="md-details" open={b.defaultOpen}>
                    <summary className="md-details-summary">
                        {renderInline(b.summary, `${k}-s`, onOpenFile)}
                    </summary>
                    {b.body && (
                        <div className="md-details-body">
                            {renderBlocks(b.body, `${k}-b`, streaming, onOpenFile, onRunCommand)}
                        </div>
                    )}
                </details>
            );
        if (b.kind === "heading") {
            const Tag = `h${b.level}` as const;
            return <Tag key={k}>{renderInline(b.text, k, onOpenFile)}</Tag>;
        }
        if (b.kind === "hr") return <hr key={k} />;
        if (b.kind === "table")
            return (
                <div key={k} className="md-table-wrap">
                    <table className="md-table">
                        <thead>
                            <tr>
                                {b.headers.map((h, hi) => (
                                    <th key={hi}>{renderInline(h, `${k}-th-${hi}`, onOpenFile)}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {b.rows.map((r, ri) => (
                                <tr key={ri}>
                                    {r.map((c, ci) => (
                                        <td key={ci}>
                                            {renderInline(c, `${k}-td-${ri}-${ci}`, onOpenFile)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        if (b.kind === "blockquote")
            return (
                <blockquote key={k}>
                    {b.lines.map((l, li) => (
                        <p key={li}>{renderInline(l, `${k}-q-${li}`, onOpenFile)}</p>
                    ))}
                </blockquote>
            );
        if (b.kind === "ul")
            return (
                <ul key={k}>
                    {b.lines.map((l, li) => (
                        <li key={li}>{renderInline(l, `${k}-u-${li}`, onOpenFile)}</li>
                    ))}
                </ul>
            );
        if (b.kind === "ol")
            return (
                <ol key={k}>
                    {b.lines.map((l, li) => (
                        <li key={li}>{renderInline(l, `${k}-o-${li}`, onOpenFile)}</li>
                    ))}
                </ol>
            );
        return (
            <p key={k}>
                {b.lines.map((l, li) => (
                    <Fragment key={li}>
                        {li > 0 ? <br /> : null}
                        {renderInline(l, `${k}-p-${li}`, onOpenFile)}
                    </Fragment>
                ))}
            </p>
        );
    });
}

const MdChunk = memo(function MdChunk({
    source,
    prefix,
    streaming,
    onOpenFile,
    onRunCommand,
}: {
    source: string;
    prefix: string;
    streaming: boolean;
    onOpenFile?: (p: string, l?: number) => void;
    onRunCommand?: (c: string) => void;
}) {
    const nodes = useMemo(
        () => renderBlocks(source, prefix, streaming, onOpenFile, onRunCommand),
        [source, prefix, streaming, onOpenFile, onRunCommand],
    );
    return <>{nodes}</>;
});

export const MarkdownView = memo(function MarkdownView({
    text,
    streaming = false,
    compact = false,
    onOpenFile,
    onRunCommand,
}: MarkdownViewProps) {
    const chunks = useMemo(() => splitChunks(text), [text]);
    return (
        <div
            className={`md-content${compact ? " md-content--compact" : ""}`}
            data-streaming={streaming ? "true" : undefined}
            dir="auto"
        >
            {chunks.map((c, i) => (
                <MdChunk
                    key={`chunk-${i}`}
                    source={c}
                    prefix={`md-${i}`}
                    streaming={streaming}
                    onOpenFile={onOpenFile}
                    onRunCommand={onRunCommand}
                />
            ))}
        </div>
    );
});
