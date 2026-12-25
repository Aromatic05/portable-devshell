import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { tokenizeLine } from "../../lib/syntax.js";
import "../../styles/transcript.css";
import { Button } from "../ui/Button.js";
import { CheckIcon, CopyIcon, FileIcon, PlayIcon } from "../ui/Icons.js";

export interface MarkdownViewProps {
    text: string;
    streaming?: boolean;
    compact?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

type MarkdownBlock =
    | { kind: "code"; lang: string; content: string; unclosed?: boolean }
    | { kind: "details"; summary: string; body: string; defaultOpen: boolean }
    | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
    | { kind: "blockquote"; lines: string[] }
    | { kind: "ul"; items: string[] }
    | { kind: "ol"; items: string[] }
    | { kind: "table"; headers: string[]; rows: string[][] }
    | { kind: "hr" }
    | { kind: "paragraph"; lines: string[] };

const SHELL_LANGUAGES = new Set(["sh", "bash", "zsh", "shell", "console"]);

const KNOWN_FILE_EXTENSIONS = new Set([
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "json",
    "jsonc",
    "css",
    "scss",
    "less",
    "html",
    "htm",
    "md",
    "mdx",
    "yml",
    "yaml",
    "toml",
    "sql",
    "sh",
    "bash",
    "zsh",
    "py",
    "rs",
    "go",
    "java",
    "kt",
    "swift",
    "c",
    "h",
    "cpp",
    "hpp",
    "rb",
    "php",
    "vue",
    "svelte",
    "astro",
    "xml",
    "svg",
    "txt",
    "env",
    "lock",
    "prisma",
    "graphql",
    "proto",
    "ini",
    "cfg",
    "conf",
]);

const KNOWN_EXTENSIONLESS_FILES = new Set([
    "dockerfile",
    "makefile",
    "readme",
    "license",
    ".gitignore",
    ".env",
    ".npmrc",
    ".prettierrc",
    ".eslintrc",
]);

const NON_FILE_TECH_NAMES = new Set([
    "node.js",
    "next.js",
    "vue.js",
    "react.js",
    "three.js",
    "express.js",
    "bun.js",
    "deno.js",
    "nuxt.js",
    "ember.js",
    "d3.js",
    "chart.js",
]);

function WrapTextIcon({ size = 12 }: { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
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
    );
}

function DiagramIcon({ size = 12 }: { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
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
    );
}

function isSafeHref(url: string): boolean {
    const trimmed = url.trim();
    if (trimmed.length === 0) {
        return false;
    }
    if (trimmed.startsWith("#")) {
        return trimmed.length > 1;
    }
    if (!/^(?:https?:\/\/|mailto:)/iu.test(trimmed)) {
        return false;
    }
    try {
        const parsed = new URL(trimmed);
        return (
            parsed.protocol === "https:" ||
            parsed.protocol === "http:" ||
            parsed.protocol === "mailto:"
        );
    } catch {
        return false;
    }
}

function isSafeImageSrc(url: string): boolean {
    const trimmed = url.trim();
    if (trimmed.length === 0) {
        return false;
    }
    if (/^(?:javascript|vbscript):/iu.test(trimmed)) {
        return false;
    }
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
        return true;
    }
    if (/^data:/iu.test(trimmed)) {
        return /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/iu.test(
            trimmed,
        );
    }
    if (!/^https?:\/\//iu.test(trimmed)) {
        return false;
    }
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
        return false;
    }
}

function isShellLanguage(lang: string): boolean {
    return SHELL_LANGUAGES.has(lang.trim().toLowerCase());
}

function extractShellCommand(content: string, lang: string): string {
    const trimmed = content.trim();
    if (lang.trim().toLowerCase() !== "console") {
        return trimmed;
    }
    const nonEmptyLines = trimmed.split("\n").filter((line) => line.trim().length > 0);
    if (nonEmptyLines.length > 0 && nonEmptyLines.every((line) => /^\s*\$\s+/u.test(line))) {
        return nonEmptyLines.map((line) => line.replace(/^\s*\$\s+/u, "")).join("\n");
    }
    return trimmed;
}

function isSafeRunnableShellCommand(command: string): boolean {
    if (command.trim().length === 0) {
        return false;
    }
    for (let i = 0; i < command.length; i += 1) {
        const code = command.charCodeAt(i);
        if (
            code <= 0x08 ||
            (code >= 0x0b && code <= 0x1f) ||
            code === 0x7f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
        ) {
            return false;
        }
    }
    if (/(?:^|[^\\])(?:\\\\)*\\\s*$/u.test(command)) {
        return false;
    }
    return true;
}

export interface ParsedFileRef {
    path: string;
    line?: number;
}

export function parseWorkspaceFileRef(raw: string): ParsedFileRef | null {
    const trimmed = raw.trim();
    if (trimmed.length < 3 || trimmed.length > 260) {
        return null;
    }
    if (/[\s"'`\\|&;$*?<>()[\]{}]/u.test(trimmed)) {
        return null;
    }
    if (trimmed.includes("://") || trimmed.startsWith("//")) {
        return null;
    }
    if (/^(?:https?|mailto|javascript|vbscript|data|ws|wss):/iu.test(trimmed)) {
        return null;
    }

    let pathPart = trimmed;
    let line: number | undefined;

    const colonLineMatch = /:(\d+)(?::\d+)?$/u.exec(pathPart);
    if (colonLineMatch !== null) {
        const parsedLine = Number.parseInt(colonLineMatch[1], 10);
        if (parsedLine > 0) {
            line = parsedLine;
            pathPart = pathPart.slice(0, colonLineMatch.index);
        }
    } else {
        const hashLineMatch = /#L(\d+)(?:-L?\d+)?$/iu.exec(pathPart);
        if (hashLineMatch !== null) {
            const parsedLine = Number.parseInt(hashLineMatch[1], 10);
            if (parsedLine > 0) {
                line = parsedLine;
                pathPart = pathPart.slice(0, hashLineMatch.index);
            }
        }
    }

    if (pathPart.length === 0 || pathPart.endsWith("/") || /^v?\d+(?:\.\d+)+$/iu.test(pathPart)) {
        return null;
    }

    const lowerPath = pathPart.toLowerCase();
    const slashIdx = pathPart.lastIndexOf("/");
    const fileName = slashIdx === -1 ? pathPart : pathPart.slice(slashIdx + 1);
    const lowerFileName = fileName.toLowerCase();

    if (fileName.length === 0) {
        return null;
    }

    if (slashIdx !== -1) {
        if (!/^(?:\.{1,2}\/|\/)?(?:@?[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/u.test(pathPart)) {
            return null;
        }
        const dotIdx = fileName.lastIndexOf(".");
        const hasExt =
            dotIdx > 0 &&
            dotIdx < fileName.length - 1 &&
            /^[A-Za-z][A-Za-z0-9]{0,9}$/u.test(fileName.slice(dotIdx + 1));
        if (hasExt || KNOWN_EXTENSIONLESS_FILES.has(lowerFileName)) {
            return { path: pathPart, line };
        }
        return null;
    }

    if (NON_FILE_TECH_NAMES.has(lowerPath)) {
        return null;
    }
    if (KNOWN_EXTENSIONLESS_FILES.has(lowerFileName)) {
        return { path: pathPart, line };
    }
    const dotIdx = fileName.lastIndexOf(".");
    if (dotIdx <= 0 || dotIdx >= fileName.length - 1) {
        return null;
    }
    const ext = fileName.slice(dotIdx + 1).toLowerCase();
    if (KNOWN_FILE_EXTENSIONS.has(ext)) {
        return { path: pathPart, line };
    }
    return null;
}

const MAX_INLINE_NESTING_DEPTH = 4;

function renderInline(
    text: string,
    keyPrefix: string,
    onOpenFile?: (path: string, line?: number) => void,
    depth = 0,
): ReactNode[] {
    const nodes: ReactNode[] = [];
    const tokenRegex =
        /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\))/gu;

    let lastIndex = 0;
    let match: RegExpExecArray | null = tokenRegex.exec(text);
    let idx = 0;

    while (match !== null) {
        if (match.index > lastIndex) {
            nodes.push(text.slice(lastIndex, match.index));
        }

        const full = match[0];
        const key = `${keyPrefix}-${idx}`;
        idx += 1;

        if (full.startsWith("`") && full.endsWith("`")) {
            const codeText = full.slice(1, -1);
            const fileRef = onOpenFile !== undefined ? parseWorkspaceFileRef(codeText) : null;
            if (fileRef !== null && onOpenFile !== undefined) {
                const title =
                    fileRef.line !== undefined
                        ? `Open ${fileRef.path} at line ${fileRef.line}`
                        : `Open ${fileRef.path}`;
                nodes.push(
                    <button
                        key={key}
                        type="button"
                        className="md-file-chip"
                        dir="ltr"
                        title={title}
                        onClick={() => onOpenFile(fileRef.path, fileRef.line)}
                    >
                        <FileIcon size={11} className="md-file-chip-icon" />
                        <code className="md-inline-code md-file-chip-code">{codeText}</code>
                    </button>,
                );
            } else {
                nodes.push(
                    <code key={key} className="md-inline-code" dir="ltr">
                        {codeText}
                    </code>,
                );
            }
        } else if (full.startsWith("**") && full.endsWith("**")) {
            const inner = full.slice(2, -2);
            nodes.push(
                <strong key={key}>
                    {depth < MAX_INLINE_NESTING_DEPTH
                        ? renderInline(inner, `${key}-b`, onOpenFile, depth + 1)
                        : inner}
                </strong>,
            );
        } else if (full.startsWith("~~") && full.endsWith("~~")) {
            const inner = full.slice(2, -2);
            nodes.push(
                <del key={key}>
                    {depth < MAX_INLINE_NESTING_DEPTH
                        ? renderInline(inner, `${key}-d`, onOpenFile, depth + 1)
                        : inner}
                </del>,
            );
        } else if (full.startsWith("*") && full.endsWith("*")) {
            const inner = full.slice(1, -1);
            nodes.push(
                <em key={key}>
                    {depth < MAX_INLINE_NESTING_DEPTH
                        ? renderInline(inner, `${key}-i`, onOpenFile, depth + 1)
                        : inner}
                </em>,
            );
        } else if (full.startsWith("![") && match[3] !== undefined) {
            const alt = match[2] ?? "";
            const src = match[3];
            if (isSafeImageSrc(src)) {
                nodes.push(
                    <img key={key} src={src} alt={alt} className="md-image" loading="lazy" />,
                );
            } else {
                nodes.push(alt.length > 0 ? alt : full);
            }
        } else if (match[4] !== undefined && match[5] !== undefined) {
            const label = match[4];
            const href = match[5];
            const fileRef = onOpenFile !== undefined ? parseWorkspaceFileRef(href) : null;
            if (fileRef !== null && onOpenFile !== undefined) {
                const title =
                    fileRef.line !== undefined
                        ? `Open ${fileRef.path} at line ${fileRef.line}`
                        : `Open ${fileRef.path}`;
                nodes.push(
                    <button
                        key={key}
                        type="button"
                        className="md-file-chip"
                        dir="ltr"
                        title={title}
                        onClick={() => onOpenFile(fileRef.path, fileRef.line)}
                    >
                        <FileIcon size={11} className="md-file-chip-icon" />
                        <span className="md-file-chip-code">
                            {depth < MAX_INLINE_NESTING_DEPTH
                                ? renderInline(label, `${key}-fl`, undefined, depth + 1)
                                : label}
                        </span>
                    </button>,
                );
            } else if (isSafeHref(href)) {
                nodes.push(
                    <a key={key} href={href} target="_blank" rel="noreferrer noopener">
                        {depth < MAX_INLINE_NESTING_DEPTH
                            ? renderInline(label, `${key}-a`, undefined, depth + 1)
                            : label}
                    </a>,
                );
            } else {
                nodes.push(full);
            }
        } else {
            nodes.push(full);
        }

        lastIndex = tokenRegex.lastIndex;
        match = tokenRegex.exec(text);
    }

    if (lastIndex < text.length) {
        nodes.push(text.slice(lastIndex));
    }

    return nodes;
}

function splitTableRow(line: string): string[] {
    const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
    return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.includes("|") && !trimmed.includes("-")) {
        return false;
    }
    const cells = splitTableRow(trimmed);
    return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function splitMarkdownChunks(source: string): string[] {
    const normalized = source.replace(/\r\n/g, "\n");
    if (normalized.trim().length === 0) {
        return [];
    }
    const lines = normalized.split("\n");
    const chunks: string[] = [];
    let current: string[] = [];
    let inFence = false;
    let detailsDepth = 0;

    const flush = (): void => {
        if (current.length > 0) {
            chunks.push(current.join("\n"));
            current = [];
        }
    };

    for (const line of lines) {
        const trimmed = line.trim();

        if (!inFence) {
            if (/^```/u.test(trimmed)) {
                if (detailsDepth === 0) {
                    flush();
                }
                inFence = true;
                current.push(line);
                continue;
            }
            const openDetailsMatches = trimmed.match(/<details(?:\s[^>]*)?>/giu);
            const closeDetailsMatches = trimmed.match(/<\/details>/giu);
            const openCount = openDetailsMatches !== null ? openDetailsMatches.length : 0;
            const closeCount = closeDetailsMatches !== null ? closeDetailsMatches.length : 0;

            if (detailsDepth === 0 && trimmed.length === 0) {
                flush();
                continue;
            }
            if (detailsDepth === 0 && /^#{1,6}\s+/u.test(line)) {
                flush();
                current.push(line);
                flush();
                continue;
            }
            if (detailsDepth === 0 && openCount > 0) {
                flush();
            }

            current.push(line);
            detailsDepth = Math.max(0, detailsDepth + openCount - closeCount);
            if (detailsDepth === 0 && closeCount > 0) {
                flush();
            }
        } else {
            current.push(line);
            if (/^```\s*$/u.test(trimmed)) {
                inFence = false;
                if (detailsDepth === 0) {
                    flush();
                }
            }
        }
    }

    flush();
    return chunks;
}

function extractDetailsBlock(
    lines: readonly string[],
    startIndex: number,
): { block: Extract<MarkdownBlock, { kind: "details" }>; nextIndex: number } {
    const firstLine = lines[startIndex].trim();
    const openTagMatch = /^<details(\s[^>]*)?>/iu.exec(firstLine);
    const attrs = openTagMatch?.[1] ?? "";
    const defaultOpen = /\bopen\b/iu.test(attrs);

    const collected: string[] = [];
    const afterOpen = firstLine.slice(openTagMatch?.[0].length ?? 0);

    let depth = 1;
    let i = startIndex;

    const firstCloseIdx = afterOpen.search(/<\/details>/iu);
    if (firstCloseIdx !== -1) {
        collected.push(afterOpen.slice(0, firstCloseIdx));
        i = startIndex + 1;
    } else {
        if (afterOpen.length > 0) {
            collected.push(afterOpen);
        }
        i = startIndex + 1;
        while (i < lines.length && depth > 0) {
            const rawLine = lines[i];
            const openMatches = rawLine.match(/<details(?:\s[^>]*)?>/giu);
            const closeMatches = rawLine.match(/<\/details>/giu);
            const openCount = openMatches !== null ? openMatches.length : 0;
            const closeCount = closeMatches !== null ? closeMatches.length : 0;

            if (depth + openCount - closeCount <= 0) {
                const closePos = rawLine.search(/<\/details>/iu);
                if (closePos > 0) {
                    collected.push(rawLine.slice(0, closePos));
                }
                depth = 0;
                i += 1;
                break;
            }
            depth += openCount - closeCount;
            collected.push(rawLine);
            i += 1;
        }
    }

    const innerRaw = collected.join("\n").trim();
    const summaryMatch = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/iu.exec(innerRaw);
    const summary =
        summaryMatch !== null && summaryMatch[1].trim().length > 0
            ? summaryMatch[1].trim()
            : "Details";
    const body =
        summaryMatch !== null
            ? `${innerRaw.slice(0, summaryMatch.index)}${innerRaw.slice(summaryMatch.index + summaryMatch[0].length)}`.trim()
            : innerRaw;

    return {
        block: { kind: "details", summary, body, defaultOpen },
        nextIndex: i,
    };
}

function parseBlocks(source: string): MarkdownBlock[] {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const blocks: MarkdownBlock[] = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        if (line.trim().length === 0) {
            i += 1;
            continue;
        }

        const fenceMatch = /^```([A-Za-z0-9._+-]*)\s*$/u.exec(line.trim());
        if (fenceMatch !== null) {
            const lang = fenceMatch[1] ?? "";
            const codeLines: string[] = [];
            i += 1;
            let closed = false;
            while (i < lines.length && !lines[i].trim().startsWith("```")) {
                codeLines.push(lines[i]);
                i += 1;
            }
            if (i < lines.length) {
                closed = true;
                i += 1;
            }
            blocks.push({ kind: "code", lang, content: codeLines.join("\n"), unclosed: !closed });
            continue;
        }

        if (/^<details(?:\s[^>]*)?>/iu.test(line.trim())) {
            const { block, nextIndex } = extractDetailsBlock(lines, i);
            blocks.push(block);
            i = nextIndex;
            continue;
        }

        const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(line);
        if (headingMatch !== null) {
            const level = Math.min(6, headingMatch[1].length) as 1 | 2 | 3 | 4 | 5 | 6;
            blocks.push({ kind: "heading", level, text: headingMatch[2].trim() });
            i += 1;
            continue;
        }

        if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(line.trim())) {
            blocks.push({ kind: "hr" });
            i += 1;
            continue;
        }

        if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const headers = splitTableRow(line);
            const rows: string[][] = [];
            i += 2;
            while (i < lines.length && lines[i].trim().length > 0 && lines[i].includes("|")) {
                rows.push(splitTableRow(lines[i]));
                i += 1;
            }
            blocks.push({ kind: "table", headers, rows });
            continue;
        }

        if (line.startsWith(">")) {
            const quoteLines: string[] = [];
            while (i < lines.length && lines[i].startsWith(">")) {
                quoteLines.push(lines[i].replace(/^>\s?/u, ""));
                i += 1;
            }
            blocks.push({ kind: "blockquote", lines: quoteLines });
            continue;
        }

        if (/^\s*[-*+]\s+/u.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i])) {
                items.push(lines[i].replace(/^\s*[-*+]\s+/u, ""));
                i += 1;
            }
            blocks.push({ kind: "ul", items });
            continue;
        }

        if (/^\s*\d+\.\s+/u.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*\d+\.\s+/u.test(lines[i])) {
                items.push(lines[i].replace(/^\s*\d+\.\s+/u, ""));
                i += 1;
            }
            blocks.push({ kind: "ol", items });
            continue;
        }

        const paraLines: string[] = [];
        while (
            i < lines.length &&
            lines[i].trim().length > 0 &&
            !/^```/u.test(lines[i].trim()) &&
            !/^<details(?:\s[^>]*)?>/iu.test(lines[i].trim()) &&
            !/^#{1,6}\s+/u.test(lines[i]) &&
            !lines[i].startsWith(">") &&
            !/^\s*[-*+]\s+/u.test(lines[i]) &&
            !/^\s*\d+\.\s+/u.test(lines[i]) &&
            !/^(?:-{3,}|\*{3,}|_{3,})$/u.test(lines[i].trim()) &&
            !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
        ) {
            paraLines.push(lines[i]);
            i += 1;
        }
        blocks.push({ kind: "paragraph", lines: paraLines });
    }

    return blocks;
}

export function HighlightedCode({ content, lang }: { content: string; lang: string }) {
    const lines = useMemo(() => content.split("\n"), [content]);
    return (
        <>
            {lines.map((line, lineIdx) => {
                const tokens = tokenizeLine(line, lang);
                return (
                    <Fragment key={lineIdx}>
                        {lineIdx > 0 ? "\n" : null}
                        {tokens.map((tok, tokIdx) =>
                            tok.kind === "plain" ? (
                                <Fragment key={tokIdx}>{tok.value}</Fragment>
                            ) : (
                                <span key={tokIdx} className={`tok-${tok.kind}`}>
                                    {tok.value}
                                </span>
                            ),
                        )}
                    </Fragment>
                );
            })}
        </>
    );
}

interface ParsedMermaidFlowEdge {
    from: string;
    to: string;
    label?: string;
}

interface ParsedMermaidDiagram {
    diagramType: string;
    participants: string[];
    edges: ParsedMermaidFlowEdge[];
}

function cleanMermaidNodeLabel(raw: string): string {
    const trimmed = raw.trim();
    const shapeMatch =
        /^[A-Za-z0-9_.-]+\s*(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\)|\{"([^"]+)"\}|\{([^}]+)\})$/u.exec(
            trimmed,
        );
    if (shapeMatch !== null) {
        const label =
            shapeMatch[1] ??
            shapeMatch[2] ??
            shapeMatch[3] ??
            shapeMatch[4] ??
            shapeMatch[5] ??
            shapeMatch[6] ??
            trimmed;
        return label.replace(/<br\s*\/?>/giu, " / ").trim();
    }
    return trimmed.replace(/^["']|["']$/gu, "");
}

function parseMermaidDiagram(source: string): ParsedMermaidDiagram {
    const lines = source
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("%%"));

    const header = lines[0] ?? "";
    const lowerHeader = header.toLowerCase();
    let diagramType = "Diagram";
    if (lowerHeader.startsWith("flowchart") || lowerHeader.startsWith("graph")) {
        diagramType = "Flowchart";
    } else if (lowerHeader.startsWith("sequencediagram")) {
        diagramType = "Sequence";
    } else if (lowerHeader.startsWith("statediagram")) {
        diagramType = "State";
    } else if (lowerHeader.startsWith("classdiagram")) {
        diagramType = "Class";
    } else if (lowerHeader.startsWith("erdiagram")) {
        diagramType = "ER Diagram";
    } else if (lowerHeader.startsWith("xychart")) {
        diagramType = "XY Chart";
    } else if (lowerHeader.startsWith("gantt")) {
        diagramType = "Gantt";
    } else if (lowerHeader.startsWith("pie")) {
        diagramType = "Pie Chart";
    } else if (lowerHeader.startsWith("mindmap")) {
        diagramType = "Mindmap";
    }

    const nodeLabels = new Map<string, string>();
    const participants: string[] = [];
    const edges: ParsedMermaidFlowEdge[] = [];

    for (const line of lines.slice(1)) {
        if (diagramType === "Sequence") {
            const participantMatch =
                /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/iu.exec(line);
            if (participantMatch !== null) {
                const alias = participantMatch[1];
                const label = (participantMatch[2] ?? alias).trim();
                nodeLabels.set(alias, label);
                if (!participants.includes(label)) {
                    participants.push(label);
                }
                continue;
            }
            const seqMsgMatch =
                /^([A-Za-z0-9_.-]+)\s*(?:->>|-->>|->|-->|-x|--x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.+)$/u.exec(
                    line,
                );
            if (seqMsgMatch !== null) {
                const from = nodeLabels.get(seqMsgMatch[1]) ?? seqMsgMatch[1];
                const to = nodeLabels.get(seqMsgMatch[2]) ?? seqMsgMatch[2];
                if (!participants.includes(from)) {
                    participants.push(from);
                }
                if (!participants.includes(to)) {
                    participants.push(to);
                }
                edges.push({ from, to, label: seqMsgMatch[3].trim() });
            }
            continue;
        }

        if (diagramType === "Flowchart" || diagramType === "State") {
            const pipeEdgeMatch = /^(.+?)\s*(?:-->|-.->|===>|==>|--)\s*\|([^|]+)\|\s*(.+)$/u.exec(
                line,
            );
            if (pipeEdgeMatch !== null) {
                const fromRaw = pipeEdgeMatch[1].trim();
                const toRaw = pipeEdgeMatch[3].trim();
                const fromId = /^([A-Za-z0-9_.-]+)/u.exec(fromRaw)?.[1];
                const toId = /^([A-Za-z0-9_.-]+)/u.exec(toRaw)?.[1];
                const fromLabel = cleanMermaidNodeLabel(fromRaw);
                const toLabel = cleanMermaidNodeLabel(toRaw);
                if (fromId !== undefined && fromLabel !== fromId) {
                    nodeLabels.set(fromId, fromLabel);
                }
                if (toId !== undefined && toLabel !== toId) {
                    nodeLabels.set(toId, toLabel);
                }
                edges.push({
                    from: fromId !== undefined ? (nodeLabels.get(fromId) ?? fromLabel) : fromLabel,
                    to: toId !== undefined ? (nodeLabels.get(toId) ?? toLabel) : toLabel,
                    label: pipeEdgeMatch[2].trim(),
                });
                continue;
            }

            const simpleEdgeMatch = /^(.+?)\s*(?:-->|-.->|==>)\s*(.+)$/u.exec(line);
            if (simpleEdgeMatch !== null) {
                const fromRaw = simpleEdgeMatch[1].trim();
                const toRaw = simpleEdgeMatch[2].trim();
                const fromId = /^([A-Za-z0-9_.-]+)/u.exec(fromRaw)?.[1];
                const toId = /^([A-Za-z0-9_.-]+)/u.exec(toRaw)?.[1];
                const fromLabel = cleanMermaidNodeLabel(fromRaw);
                const toLabel = cleanMermaidNodeLabel(toRaw);
                if (fromId !== undefined && fromLabel !== fromId) {
                    nodeLabels.set(fromId, fromLabel);
                }
                if (toId !== undefined && toLabel !== toId) {
                    nodeLabels.set(toId, toLabel);
                }
                edges.push({
                    from: fromId !== undefined ? (nodeLabels.get(fromId) ?? fromLabel) : fromLabel,
                    to: toId !== undefined ? (nodeLabels.get(toId) ?? toLabel) : toLabel,
                });
                continue;
            }

            const nodeDefMatch =
                /^([A-Za-z0-9_.-]+)\s*(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\))$/u.exec(
                    line,
                );
            if (nodeDefMatch !== null) {
                const id = nodeDefMatch[1];
                const label = cleanMermaidNodeLabel(line);
                nodeLabels.set(id, label);
            }
        }
    }

    return { diagramType, participants, edges };
}

function MermaidBlock({ content }: { content: string }) {
    const [showRaw, setShowRaw] = useState(false);
    const [copied, setCopied] = useState(false);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    const parsed = useMemo(() => parseMermaidDiagram(content), [content]);

    const handleCopy = (): void => {
        if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
            void navigator.clipboard.writeText(content).then(
                () => {
                    setCopied(true);
                    if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current);
                    }
                    copyTimerRef.current = window.setTimeout(() => {
                        setCopied(false);
                        copyTimerRef.current = null;
                    }, 1600);
                },
                () => undefined,
            );
        }
    };

    const hasVisualPreview = parsed.edges.length > 0 || parsed.participants.length > 0;

    return (
        <div className="md-mermaid-card" dir="ltr">
            <div className="md-mermaid-header">
                <span className="md-mermaid-title">
                    <DiagramIcon size={13} />
                    <span className="mono">mermaid</span>
                    <span className="md-mermaid-type-badge">{parsed.diagramType}</span>
                </span>
                <div className="md-code-actions">
                    {hasVisualPreview ? (
                        <Button
                            variant="ghost"
                            size="xs"
                            className={`md-code-action-btn${showRaw ? " md-code-action-btn--active" : ""}`}
                            onClick={() => setShowRaw((prev) => !prev)}
                            aria-pressed={showRaw}
                            aria-label={
                                showRaw ? "Show diagram preview" : "Show raw Mermaid source"
                            }
                            title={showRaw ? "Show diagram preview" : "Show raw source"}
                        >
                            <span>{showRaw ? "Preview" : "Raw"}</span>
                        </Button>
                    ) : null}
                    <Button
                        variant="ghost"
                        size="xs"
                        className="md-code-copy-btn md-code-action-btn"
                        onClick={handleCopy}
                        aria-label={copied ? "Copied Mermaid diagram" : "Copy Mermaid diagram"}
                        title={copied ? "Copied" : "Copy diagram"}
                    >
                        {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        <span>{copied ? "Copied" : "Copy"}</span>
                    </Button>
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
                    {hasVisualPreview ? (
                        <>
                            {parsed.participants.length > 0 ? (
                                <div className="md-mermaid-participants">
                                    {parsed.participants.map((participant) => (
                                        <span key={participant} className="md-mermaid-participant">
                                            {participant}
                                        </span>
                                    ))}
                                </div>
                            ) : null}
                            <div className="md-mermaid-flow">
                                {parsed.edges.map((edge, idx) => (
                                    <div
                                        key={`${edge.from}-${edge.to}-${idx}`}
                                        className="md-mermaid-edge-row"
                                    >
                                        <span className="md-mermaid-node">{edge.from}</span>
                                        <span className="md-mermaid-arrow-wrap" aria-hidden="true">
                                            {edge.label !== undefined && edge.label.length > 0 ? (
                                                <span className="md-mermaid-edge-label">
                                                    {edge.label}
                                                </span>
                                            ) : null}
                                            <span>→</span>
                                        </span>
                                        <span className="md-mermaid-node">{edge.to}</span>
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
    onRunCommand?: (command: string) => void;
}) {
    const [copied, setCopied] = useState(false);
    const [wrapLines, setWrapLines] = useState(false);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    if (lang.trim().toLowerCase() === "mermaid") {
        return <MermaidBlock content={content} />;
    }

    const extractedCommand = isShellLanguage(lang) ? extractShellCommand(content, lang) : "";
    const canRunInTerminal =
        onRunCommand !== undefined && isShellLanguage(lang) && extractedCommand.length > 0;
    const isCommandSafe = isSafeRunnableShellCommand(extractedCommand);
    const runDisabled = streaming || unclosed || !isCommandSafe;
    const runTitle =
        streaming || unclosed
            ? "Wait for command to finish streaming"
            : !isCommandSafe
              ? "Command contains unsafe control characters or incomplete continuation"
              : "Run in terminal";

    const handleCopy = (): void => {
        if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
            void navigator.clipboard.writeText(content).then(
                () => {
                    setCopied(true);
                    if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current);
                    }
                    copyTimerRef.current = window.setTimeout(() => {
                        setCopied(false);
                        copyTimerRef.current = null;
                    }, 1600);
                },
                () => undefined,
            );
        }
    };

    const handleRun = (): void => {
        if (onRunCommand === undefined || runDisabled) {
            return;
        }
        if (extractedCommand.length > 0) {
            onRunCommand(extractedCommand);
        }
    };

    return (
        <div className="md-code-block" dir="ltr">
            <div className="md-code-header">
                <span className="md-code-header-left">
                    <span className="md-code-lang mono">{lang.length > 0 ? lang : "text"}</span>
                </span>
                <div className="md-code-actions">
                    {canRunInTerminal ? (
                        <Button
                            variant="ghost"
                            size="xs"
                            className="md-code-action-btn md-code-action-btn--run"
                            disabled={runDisabled}
                            onClick={handleRun}
                            aria-label="Run in terminal"
                            title={runTitle}
                        >
                            <PlayIcon size={11} />
                            <span>Run</span>
                        </Button>
                    ) : null}
                    <Button
                        variant="ghost"
                        size="xs"
                        className={`md-code-action-btn${wrapLines ? " md-code-action-btn--active" : ""}`}
                        onClick={() => setWrapLines((prev) => !prev)}
                        aria-pressed={wrapLines}
                        aria-label={wrapLines ? "Disable line wrap" : "Enable line wrap"}
                        title={wrapLines ? "Disable line wrap" : "Wrap lines"}
                    >
                        <WrapTextIcon size={12} />
                        <span>Wrap</span>
                    </Button>
                    <Button
                        variant="ghost"
                        size="xs"
                        className="md-code-copy-btn md-code-action-btn"
                        onClick={handleCopy}
                        aria-label={copied ? "Copied code" : "Copy code"}
                        title={copied ? "Copied" : "Copy code"}
                    >
                        {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        <span>{copied ? "Copied" : "Copy"}</span>
                    </Button>
                </div>
            </div>
            <pre className={`md-code-pre${wrapLines ? " md-code-pre--wrap" : ""}`}>
                <code>
                    <HighlightedCode content={content} lang={lang} />
                </code>
            </pre>
        </div>
    );
}

interface MarkdownBlocksListProps {
    source: string;
    keyPrefix: string;
    streaming?: boolean;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

function renderBlockList({
    source,
    keyPrefix,
    streaming = false,
    onOpenFile,
    onRunCommand,
}: MarkdownBlocksListProps): ReactNode[] {
    const blocks = parseBlocks(source);
    return blocks.map((block, index) => {
        const key = `${keyPrefix}-${index}`;
        switch (block.kind) {
            case "code":
                return (
                    <CodeBlock
                        key={key}
                        lang={block.lang}
                        content={block.content}
                        streaming={streaming}
                        unclosed={block.unclosed === true}
                        onRunCommand={onRunCommand}
                    />
                );
            case "details":
                return (
                    <details key={key} className="md-details" open={block.defaultOpen}>
                        <summary className="md-details-summary">
                            {renderInline(block.summary, `${key}-sum`, onOpenFile)}
                        </summary>
                        {block.body.length > 0 ? (
                            <div className="md-details-body">
                                {renderBlockList({
                                    source: block.body,
                                    keyPrefix: `${key}-body`,
                                    streaming,
                                    onOpenFile,
                                    onRunCommand,
                                })}
                            </div>
                        ) : null}
                    </details>
                );
            case "heading": {
                const content = renderInline(block.text, key, onOpenFile);
                if (block.level === 1) return <h1 key={key}>{content}</h1>;
                if (block.level === 2) return <h2 key={key}>{content}</h2>;
                if (block.level === 3) return <h3 key={key}>{content}</h3>;
                if (block.level === 4) return <h4 key={key}>{content}</h4>;
                if (block.level === 5) return <h5 key={key}>{content}</h5>;
                return <h6 key={key}>{content}</h6>;
            }
            case "hr":
                return <hr key={key} />;
            case "table":
                return (
                    <div key={key} className="md-table-wrap">
                        <table className="md-table">
                            <thead>
                                <tr>
                                    {block.headers.map((header, idx) => (
                                        <th key={`${key}-th-${idx}`}>
                                            {renderInline(header, `${key}-th-${idx}`, onOpenFile)}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {block.rows.map((row, rIdx) => (
                                    <tr key={`${key}-tr-${rIdx}`}>
                                        {row.map((cell, cIdx) => (
                                            <td key={`${key}-td-${rIdx}-${cIdx}`}>
                                                {renderInline(
                                                    cell,
                                                    `${key}-td-${rIdx}-${cIdx}`,
                                                    onOpenFile,
                                                )}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                );
            case "blockquote":
                return (
                    <blockquote key={key}>
                        {block.lines.map((line, idx) => (
                            <p key={`${key}-q-${idx}`}>
                                {renderInline(line, `${key}-q-${idx}`, onOpenFile)}
                            </p>
                        ))}
                    </blockquote>
                );
            case "ul":
                return (
                    <ul key={key}>
                        {block.items.map((item, idx) => (
                            <li key={`${key}-u-${idx}`}>
                                {renderInline(item, `${key}-u-${idx}`, onOpenFile)}
                            </li>
                        ))}
                    </ul>
                );
            case "ol":
                return (
                    <ol key={key}>
                        {block.items.map((item, idx) => (
                            <li key={`${key}-o-${idx}`}>
                                {renderInline(item, `${key}-o-${idx}`, onOpenFile)}
                            </li>
                        ))}
                    </ol>
                );
            case "paragraph":
                return (
                    <p key={key}>
                        {block.lines.map((line, idx) => (
                            <Fragment key={`${key}-p-${idx}`}>
                                {idx > 0 ? <br /> : null}
                                {renderInline(line, `${key}-p-${idx}`, onOpenFile)}
                            </Fragment>
                        ))}
                    </p>
                );
        }
    });
}

const MemoizedMarkdownChunk = memo(function MemoizedMarkdownChunk({
    source,
    keyPrefix,
    streaming = false,
    onOpenFile,
    onRunCommand,
}: MarkdownBlocksListProps) {
    const rendered = useMemo(
        () => renderBlockList({ source, keyPrefix, streaming, onOpenFile, onRunCommand }),
        [source, keyPrefix, streaming, onOpenFile, onRunCommand],
    );
    return <>{rendered}</>;
});

export const MarkdownView = memo(function MarkdownView({
    text,
    streaming = false,
    compact = false,
    onOpenFile,
    onRunCommand,
}: MarkdownViewProps) {
    const chunks = useMemo(() => splitMarkdownChunks(text), [text]);

    return (
        <div
            className={`md-content${compact ? " md-content--compact" : ""}`}
            data-streaming={streaming ? "true" : undefined}
            dir="auto"
        >
            {chunks.map((chunk, index) => (
                <MemoizedMarkdownChunk
                    key={`chunk-${index}`}
                    source={chunk}
                    keyPrefix={`md-${index}`}
                    streaming={streaming}
                    onOpenFile={onOpenFile}
                    onRunCommand={onRunCommand}
                />
            ))}
        </div>
    );
});
