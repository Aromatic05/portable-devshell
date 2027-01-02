import { highlight, supportsLanguage } from "cli-highlight";
import { Marked, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import wrapAnsi from "wrap-ansi";

const marked = new Marked(markedCjkFriendly());

export const ANSI = {
    r: "\x1b[0m",
    b: "\x1b[1m",
    d: "\x1b[2m",
    i: "\x1b[3m",
    u: "\x1b[4m",
    s: "\x1b[9m",
    red: "\x1b[31m",
    grn: "\x1b[32m",
    yel: "\x1b[33m",
    blu: "\x1b[34m",
    mag: "\x1b[35m",
    cyn: "\x1b[36m",
    gry: "\x1b[90m",
} as const;

const ENTITIES: Readonly<Record<string, string>> = {
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&nbsp;": " ",
    "&amp;": "&",
};
const unescapeHtml = (s: string): string =>
    s.replace(
        /&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|nbsp|amp));/giu,
        (m, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
            if (hex || dec) {
                const cp = Number.parseInt((hex ?? dec)!, hex ? 16 : 10);
                return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
            }
            return named ? (ENTITIES[`&${named.toLowerCase()};`] ?? m) : m;
        },
    );
const wrap = (s: string, w: number, trim = true): string => wrapAnsi(s, w, { hard: true, trim });

function highlightCode(code: string, lang: string | undefined): string {
    const key = lang?.trim().split(/\s+/u)[0]?.toLowerCase();
    if (!key || !supportsLanguage(key)) return code;
    try {
        return highlight(code, { language: key, ignoreIllegals: true });
    } catch {
        return code;
    }
}

/** CommonMark fence scanner: NEVER modifies closed fences (R35). Closes unclosed fence ONLY when streaming. */
export function normalizeStreamingMarkdown(markdown: string, isStreaming: boolean): string {
    if (!isStreaming) return markdown;
    let fenceChar: "`" | "~" | null = null;
    let fenceLen = 0;
    for (const line of markdown.split(/\r?\n/u)) {
        if (fenceChar === null) {
            const open = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
            if (!open) continue;
            const ch = open[1]![0] as "`" | "~";
            if (ch === "`" && (open[2] ?? "").includes("`")) continue;
            fenceChar = ch;
            fenceLen = open[1]!.length;
        } else {
            const close = (fenceChar === "`" ? /^ {0,3}(`{3,})\s*$/u : /^ {0,3}(~{3,})\s*$/u).exec(
                line,
            );
            if (close && close[1]!.length >= fenceLen) [fenceChar, fenceLen] = [null, 0];
        }
    }
    return fenceChar === null
        ? markdown
        : `${markdown}${markdown.endsWith("\n") ? "" : "\n"}${fenceChar.repeat(fenceLen)}`;
}

const INLINE_WRAP: Readonly<Record<string, string>> = { strong: ANSI.b, em: ANSI.i, del: ANSI.s };

function renderInline(tokens: readonly Token[] | undefined): string {
    if (!tokens?.length) return "";
    return tokens
        .map((token) => {
            if (token.type in INLINE_WRAP) {
                return `${INLINE_WRAP[token.type]}${renderInline((token as Tokens.Strong).tokens)}${ANSI.r}`;
            }
            switch (token.type) {
                case "text": {
                    const t = token as Tokens.Text;
                    return t.tokens ? renderInline(t.tokens) : unescapeHtml(t.text);
                }
                case "escape":
                    return (token as Tokens.Escape).text;
                case "codespan":
                    return `${ANSI.cyn}\`${unescapeHtml((token as Tokens.Codespan).text)}\`${ANSI.r}`;
                case "link": {
                    const l = token as Tokens.Link;
                    const label = renderInline(l.tokens) || unescapeHtml(l.text) || l.href;
                    return label === l.href
                        ? `${ANSI.u}${ANSI.blu}${l.href}${ANSI.r}`
                        : `${ANSI.u}${ANSI.blu}${label}${ANSI.r} ${ANSI.d}(${l.href})${ANSI.r}`;
                }
                case "image":
                    return `${ANSI.d}[image: ${unescapeHtml((token as Tokens.Image).text || (token as Tokens.Image).href)}]${ANSI.r}`;
                case "br":
                    return "\n";
                default:
                    return "raw" in token && typeof token.raw === "string" ? token.raw : "";
            }
        })
        .join("");
}

function fitCell(text: string, maxW: number): string {
    const plain = stripAnsi(text);
    const vis = stringWidth(plain);
    if (vis <= maxW) return `${text}${" ".repeat(maxW - vis)}`;
    let acc = "";
    let w = 0;
    for (const ch of plain) {
        const cw = stringWidth(ch);
        if (w + cw > Math.max(1, maxW - 1)) break;
        acc += ch;
        w += cw;
    }
    return `${acc}…${" ".repeat(Math.max(0, maxW - w - 1))}`;
}

function renderTable(table: Tokens.Table, width: number): string {
    const cols = table.header.length;
    if (cols === 0) return "";
    const head = table.header.map((c) => renderInline(c.tokens));
    const rows = table.rows.map((r) => r.map((c) => renderInline(c.tokens)));
    const natural = Array.from({ length: cols }, (_, i) =>
        Math.max(
            3,
            stringWidth(stripAnsi(head[i] ?? "")),
            ...rows.map((r) => stringWidth(stripAnsi(r[i] ?? ""))),
        ),
    );
    const avail = Math.max(cols * 3, width - (cols * 3 + 1));
    const total = natural.reduce((a, b) => a + b, 0);
    const widths =
        total <= avail ? natural : natural.map((w) => Math.max(3, Math.floor((w / total) * avail)));

    const rule = (l: string, m: string, r: string) =>
        `${ANSI.gry}${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${r}${ANSI.r}`;
    const fmt = (cells: readonly string[], bold = false) =>
        `${ANSI.gry}│${ANSI.r} ${widths.map((w, i) => (bold ? `${ANSI.b}${fitCell(cells[i] ?? "", w)}${ANSI.r}` : fitCell(cells[i] ?? "", w))).join(` ${ANSI.gry}│${ANSI.r} `)} ${ANSI.gry}│${ANSI.r}`;
    return [
        rule("┌", "┬", "┐"),
        fmt(head, true),
        rule("├", "┼", "┤"),
        ...rows.map((r) => fmt(r)),
        rule("└", "┴", "┘"),
    ].join("\n");
}

function renderList(list: Tokens.List, width: number, indent: number): string {
    const pad = " ".repeat(indent);
    const start = typeof list.start === "number" ? list.start : 1;
    const itemW = Math.max(12, width - indent - 3);
    const out: string[] = [];
    list.items.forEach((item, idx) => {
        const marker = item.task
            ? item.checked
                ? `${ANSI.grn}☑${ANSI.r} `
                : `${ANSI.gry}☐${ANSI.r} `
            : list.ordered
              ? `${ANSI.cyn}${start + idx}.${ANSI.r} `
              : `${ANSI.cyn}•${ANSI.r} `;
        const body = item.tokens
            .map((sub) =>
                sub.type === "list"
                    ? renderList(sub as Tokens.List, width, indent + 2)
                    : sub.type === "text"
                      ? wrap(
                            (sub as Tokens.Text).tokens
                                ? renderInline((sub as Tokens.Text).tokens)
                                : unescapeHtml((sub as Tokens.Text).text),
                            itemW,
                        )
                      : sub.type === "paragraph"
                        ? wrap(renderInline((sub as Tokens.Paragraph).tokens), itemW)
                        : renderBlocks([sub], itemW, indent + 2),
            )
            .filter(Boolean)
            .join("\n");
        body.split("\n").forEach((line, i) =>
            out.push(i === 0 ? `${pad}${marker}${line}` : `${pad}  ${line}`),
        );
    });
    return out.join("\n");
}

function renderBlocks(tokens: readonly Token[], width: number, indent = 0): string {
    const out: string[] = [];
    for (const token of tokens) {
        switch (token.type) {
            case "space":
                break;
            case "heading": {
                const h = token as Tokens.Heading;
                const c = h.depth === 1 ? ANSI.cyn : h.depth === 2 ? ANSI.yel : ANSI.mag;
                out.push(
                    wrap(
                        `${ANSI.b}${c}${"#".repeat(h.depth)} ${renderInline(h.tokens)}${ANSI.r}`,
                        width,
                    ),
                );
                break;
            }
            case "paragraph":
                out.push(wrap(renderInline((token as Tokens.Paragraph).tokens), width));
                break;
            case "code": {
                const c = token as Tokens.Code;
                const lang = c.lang?.trim() || "text";
                const innerW = Math.max(10, width - 3);
                const lines = highlightCode(c.text, c.lang)
                    .split(/\r?\n/u)
                    .flatMap((l) => wrap(l, innerW, false).split("\n"));
                out.push(
                    [
                        `${ANSI.gry}╭─ ${ANSI.cyn}${lang}${ANSI.gry} ${"─".repeat(Math.max(2, Math.min(40, innerW - lang.length - 2)))}${ANSI.r}`,
                        ...lines.map((l) => `${ANSI.gry}│${ANSI.r} ${l}`),
                        `${ANSI.gry}╰${"─".repeat(Math.max(4, Math.min(44, innerW)))}${ANSI.r}`,
                    ].join("\n"),
                );
                break;
            }
            case "blockquote":
                out.push(
                    renderBlocks(
                        (token as Tokens.Blockquote).tokens,
                        Math.max(10, width - 3),
                        indent,
                    )
                        .split("\n")
                        .map((l) => `${ANSI.gry}│${ANSI.r} ${ANSI.d}${l}${ANSI.r}`)
                        .join("\n"),
                );
                break;
            case "list":
                out.push(renderList(token as Tokens.List, width, indent));
                break;
            case "table":
                out.push(renderTable(token as Tokens.Table, width));
                break;
            case "hr":
                out.push(`${ANSI.gry}${"─".repeat(Math.max(8, Math.min(48, width)))}${ANSI.r}`);
                break;
            default: {
                const raw =
                    "text" in token && typeof token.text === "string"
                        ? token.text
                        : "raw" in token && typeof token.raw === "string"
                          ? token.raw
                          : "";
                if (raw.trim()) out.push(wrap(`${ANSI.d}${raw.trim()}${ANSI.r}`, width));
                break;
            }
        }
    }
    return out.join("\n\n");
}

export const renderMarkdownToAnsi = (
    markdown: string,
    width = 80,
    options: { readonly isStreaming?: boolean } = {},
): string =>
    markdown
        ? renderBlocks(
              marked.lexer(normalizeStreamingMarkdown(markdown, options.isStreaming ?? false)),
              Math.max(20, width),
          )
        : "";
