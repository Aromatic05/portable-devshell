import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { tokenizeLine } from "../../lib/syntax.js";
import { Button } from "../ui/Button.js";
import { CheckIcon, CopyIcon } from "../ui/Icons.js";

export interface MarkdownViewProps {
    text: string;
}

type MarkdownBlock =
    | { kind: "code"; lang: string; content: string }
    | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
    | { kind: "blockquote"; lines: string[] }
    | { kind: "ul"; items: string[] }
    | { kind: "ol"; items: string[] }
    | { kind: "table"; headers: string[]; rows: string[][] }
    | { kind: "hr" }
    | { kind: "paragraph"; lines: string[] };

function isSafeHref(url: string): boolean {
    try {
        const parsed = new URL(url, "https://example.invalid");
        return (
            parsed.protocol === "https:" ||
            parsed.protocol === "http:" ||
            parsed.protocol === "mailto:"
        );
    } catch {
        return false;
    }
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
    const nodes: ReactNode[] = [];
    const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|\[([^\]]+)\]\(([^)\s]+)\))/gu;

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
            nodes.push(
                <code key={key} className="md-inline-code" dir="ltr">
                    {full.slice(1, -1)}
                </code>,
            );
        } else if (full.startsWith("**") && full.endsWith("**")) {
            nodes.push(<strong key={key}>{full.slice(2, -2)}</strong>);
        } else if (full.startsWith("~~") && full.endsWith("~~")) {
            nodes.push(<del key={key}>{full.slice(2, -2)}</del>);
        } else if (full.startsWith("*") && full.endsWith("*")) {
            nodes.push(<em key={key}>{full.slice(1, -1)}</em>);
        } else if (match[2] !== undefined && match[3] !== undefined) {
            const label = match[2];
            const href = match[3];
            if (isSafeHref(href)) {
                nodes.push(
                    <a key={key} href={href} target="_blank" rel="noreferrer noopener">
                        {label}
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
            while (i < lines.length && !lines[i].trim().startsWith("```")) {
                codeLines.push(lines[i]);
                i += 1;
            }
            if (i < lines.length) {
                i += 1;
            }
            blocks.push({ kind: "code", lang, content: codeLines.join("\n") });
            continue;
        }

        const headingMatch = /^(#{1,4})\s+(.+)$/u.exec(line);
        if (headingMatch !== null) {
            const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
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
            !/^#{1,4}\s+/u.test(lines[i]) &&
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

function CodeBlock({ lang, content }: { lang: string; content: string }) {
    const [copied, setCopied] = useState(false);

    const handleCopy = (): void => {
        if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
            void navigator.clipboard.writeText(content).then(
                () => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                },
                () => undefined,
            );
        }
    };

    return (
        <div className="md-code-block" dir="ltr">
            <div className="md-code-header">
                <span className="md-code-lang mono">{lang.length > 0 ? lang : "text"}</span>
                <Button
                    variant="ghost"
                    size="xs"
                    className="md-code-copy-btn"
                    onClick={handleCopy}
                    aria-label={copied ? "Copied code" : "Copy code"}
                    title={copied ? "Copied" : "Copy code"}
                >
                    {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    <span>{copied ? "Copied" : "Copy"}</span>
                </Button>
            </div>
            <pre className="md-code-pre">
                <code>
                    <HighlightedCode content={content} lang={lang} />
                </code>
            </pre>
        </div>
    );
}

export const MarkdownView = memo(function MarkdownView({ text }: MarkdownViewProps) {
    const blocks = useMemo(() => parseBlocks(text), [text]);

    return (
        <div className="md-content" dir="auto">
            {blocks.map((block, index) => {
                const key = `md-${index}`;
                switch (block.kind) {
                    case "code":
                        return <CodeBlock key={key} lang={block.lang} content={block.content} />;
                    case "heading": {
                        const content = renderInline(block.text, key);
                        if (block.level === 1) return <h1 key={key}>{content}</h1>;
                        if (block.level === 2) return <h2 key={key}>{content}</h2>;
                        if (block.level === 3) return <h3 key={key}>{content}</h3>;
                        return <h4 key={key}>{content}</h4>;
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
                                                    {renderInline(header, `${key}-th-${idx}`)}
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
                                        {renderInline(line, `${key}-q-${idx}`)}
                                    </p>
                                ))}
                            </blockquote>
                        );
                    case "ul":
                        return (
                            <ul key={key}>
                                {block.items.map((item, idx) => (
                                    <li key={`${key}-u-${idx}`}>
                                        {renderInline(item, `${key}-u-${idx}`)}
                                    </li>
                                ))}
                            </ul>
                        );
                    case "ol":
                        return (
                            <ol key={key}>
                                {block.items.map((item, idx) => (
                                    <li key={`${key}-o-${idx}`}>
                                        {renderInline(item, `${key}-o-${idx}`)}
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
                                        {renderInline(line, `${key}-p-${idx}`)}
                                    </Fragment>
                                ))}
                            </p>
                        );
                }
            })}
        </div>
    );
});
