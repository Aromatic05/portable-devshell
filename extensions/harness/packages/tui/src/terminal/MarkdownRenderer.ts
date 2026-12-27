import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import wrapAnsiLib from "wrap-ansi";
import { splitComposerGraphemes } from "../interaction/ComposerState.js";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const MAX_CACHE = 16;
const mdCache = new WeakMap<object, Map<string, readonly string[]>>();

const LANGS = {
    bash,
    c,
    cpp,
    css,
    diff,
    dockerfile,
    go,
    graphql,
    ini,
    java,
    javascript,
    json,
    kotlin,
    markdown,
    plaintext,
    python,
    rust,
    scss,
    sql,
    typescript,
    xml,
    yaml,
};
for (const [name, grammar] of Object.entries(LANGS)) hljs.registerLanguage(name, grammar);

const LANG_ALIASES: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    html: "xml",
    htm: "xml",
    svg: "xml",
    jsonc: "json",
    sh: "bash",
    zsh: "bash",
    shell: "bash",
    console: "bash",
    py: "python",
    rs: "rust",
    kt: "kotlin",
    h: "c",
    hpp: "cpp",
    yml: "yaml",
    md: "markdown",
    patch: "diff",
    docker: "dockerfile",
    toml: "ini",
    gql: "graphql",
    text: "plaintext",
    txt: "plaintext",
};

const markedEngine = new Marked({ gfm: true, breaks: false }, markedCjkFriendly());

const useColor = (explicit?: boolean) =>
    explicit ?? !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "");
const style = (t: string, sgr: string, ansi: boolean) =>
    !ansi || !t ? t : `${ESC}[${sgr}m${t}${RESET}`;
const fnv1aHash = (text: string) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16);
};

function truncateAnsi(line: string, maxW: number, ansi: boolean): string {
    const w = Math.max(0, Math.floor(maxW));
    const src = ansi ? line : stripAnsi(line);
    if (!w) return "";
    if (stringWidth(src) <= w) return src;
    if (w === 1) return "…";
    const head = wrapAnsiLib(src, w - 1, { hard: true, trim: false }).split("\n")[0] ?? "";
    if (stringWidth(head) > w - 1) return "…";
    return `${head}…${ansi ? RESET : ""}`;
}

export function wrapAnsi(
    line: string,
    maxW: number,
    ansi = true,
    firstPfx = "",
    contPfx = "",
): string[] {
    const safeW = Math.max(1, Math.floor(maxW));
    const fit = (p: string) => {
        const c = ansi ? p : stripAnsi(p);
        return stringWidth(c) >= safeW ? truncateAnsi(c, Math.max(0, safeW - 1), ansi) : c;
    };
    const [fp, cp] = [fit(firstPfx), fit(contPfx)];
    const [fb, cb] = [Math.max(1, safeW - stringWidth(fp)), Math.max(1, safeW - stringWidth(cp))];
    const src = (ansi ? line : stripAnsi(line)).replace(/\t/gu, "    ");
    if (!src) return [fp];
    const wrapWith = (text: string, cols: number): string[] => {
        if (text.includes("\u200d")) {
            const plain = stripAnsi(text);
            const lines: string[] = [];
            let cur = "";
            let curW = 0;
            for (const g of splitComposerGraphemes(plain)) {
                const gw = Math.max(0, stringWidth(g));
                if (curW > 0 && curW + gw > cols) {
                    lines.push(cur);
                    cur = g;
                    curW = gw;
                } else {
                    cur += g;
                    curW += gw;
                }
            }
            if (cur || !lines.length) lines.push(cur);
            return lines.map((s) => (stringWidth(s) > cols ? truncateAnsi(s, cols, ansi) : s));
        }
        const leading = /^ +/u.exec(stripAnsi(text))?.[0] ?? "";
        const preserveIndent = leading.length > 0 && leading.length < cols;
        const wrapped = wrapAnsiLib(text, cols, { hard: true, trim: !preserveIndent }).split("\n");
        return wrapped.map((seg) => {
            const cleanSeg = preserveIndent ? seg.replace(/ +$/u, "") : seg;
            return stringWidth(cleanSeg) > cols ? truncateAnsi(cleanSeg, cols, ansi) : cleanSeg;
        });
    };
    const raw =
        fb === cb
            ? wrapWith(src, fb)
            : (() => {
                  const first = wrapWith(src, fb);
                  if (first.length <= 1) return first;
                  return [first[0]!, ...wrapWith(first.slice(1).join(" "), cb)];
              })();
    return raw.map((seg, i) => `${i === 0 ? fp : cp}${seg}`);
}

const padRight = (line: string, w: number) => {
    const v = stringWidth(line);
    return v >= w ? line : `${line}${" ".repeat(w - v)}`;
};

const ENTITIES: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#x27;": "'",
    "&#39;": "'",
};
const decodeEntities = (raw: string) =>
    raw.includes("&")
        ? raw.replace(/&(?:amp|lt|gt|quot|#x27|#39);/gu, (m) => ENTITIES[m] ?? m)
        : raw;

function hljsSgr(cls: string): string {
    if (/(?:^| )hljs-(?:comment|quote|doctag)\b/u.test(cls)) return "2;90";
    if (/(?:^| )hljs-(?:string|regexp|template-variable|addition|char)\b/u.test(cls)) return "32";
    if (/(?:^| )(?:hljs-(?:number|literal|symbol|bullet)|constant_)\b/u.test(cls)) return "33";
    if (/(?:^| )(?:function_|hljs-section)\b/u.test(cls)) return "34";
    if (/(?:^| )hljs-(?:keyword|selector-tag|meta|template-tag|deletion)\b/u.test(cls)) return "35";
    if (/(?:^| )(?:hljs-(?:type|built_in|title|attr|tag|name|property)|class_)\b/u.test(cls))
        return "36";
    return "";
}

function highlightCodeBlock(code: string, lang: string, ansi: boolean): string[] {
    if (!ansi || !code) return code.split("\n");
    const key = lang.trim().toLowerCase();
    const mapped = LANG_ALIASES[key] ?? key;
    if (!mapped || mapped === "plaintext" || !hljs.getLanguage(mapped)) return code.split("\n");
    let html: string;
    try {
        html = hljs.highlight(code, { language: mapped, ignoreIllegals: true }).value;
    } catch {
        return code.split("\n");
    }
    const lines: string[] = [""];
    const stack: string[] = [""];
    const emit = (raw: string) => {
        if (!raw) return;
        const sgr = stack[stack.length - 1] ?? "";
        const parts = decodeEntities(raw).split("\n");
        for (let i = 0; i < parts.length; i += 1) {
            if (i > 0) lines.push("");
            const part = parts[i]!;
            if (part) lines[lines.length - 1] += sgr ? style(part, sgr, true) : part;
        }
    };
    const tagRe = /<span class="([^"]+)">|<\/span>/gu;
    let last = 0;
    for (let m = tagRe.exec(html); m !== null; m = tagRe.exec(html)) {
        if (m.index > last) emit(html.slice(last, m.index));
        if (m[1] !== undefined) stack.push(hljsSgr(m[1]));
        else if (stack.length > 1) stack.pop();
        last = tagRe.lastIndex;
    }
    if (last < html.length) emit(html.slice(last));
    return lines;
}

function renderInlineTokens(tokens: readonly Token[] | undefined, ansi: boolean): string {
    if (!tokens?.length) return "";
    let out = "";
    for (const tok of tokens) {
        switch (tok.type) {
            case "text": {
                const t = tok as Tokens.Text;
                out += t.tokens?.length ? renderInlineTokens(t.tokens, ansi) : t.text;
                break;
            }
            case "escape":
                out += (tok as Tokens.Escape).text;
                break;
            case "br":
                out += "\n";
                break;
            case "codespan":
                out += style((tok as Tokens.Codespan).text, "33", ansi);
                break;
            case "strong": {
                const inner = renderInlineTokens((tok as Tokens.Strong).tokens, ansi);
                out += ansi ? `${ESC}[1m${inner}${ESC}[22m` : inner;
                break;
            }
            case "em": {
                const inner = renderInlineTokens((tok as Tokens.Em).tokens, ansi);
                out += ansi ? `${ESC}[3m${inner}${ESC}[23m` : inner;
                break;
            }
            case "del": {
                const inner = renderInlineTokens((tok as Tokens.Del).tokens, ansi);
                out += ansi ? `${ESC}[9m${inner}${ESC}[29m` : inner;
                break;
            }
            case "link": {
                const l = tok as Tokens.Link;
                const label = l.tokens?.length ? renderInlineTokens(l.tokens, ansi) : l.text;
                out += ansi
                    ? `${ESC}[4;36m${label}${RESET} ${ESC}[2m(${l.href})${RESET}`
                    : `${label} (${l.href})`;
                break;
            }
            case "image": {
                const img = tok as Tokens.Image;
                out += img.text || img.href;
                break;
            }
            default:
                if ("raw" in tok && typeof tok.raw === "string") out += tok.raw;
                break;
        }
    }
    return out;
}

function tableColWidths(
    rows: readonly (readonly string[])[],
    cols: number,
    avail: number,
): number[] {
    const nat = Array.from({ length: cols }, (_, c) =>
        Math.max(1, ...rows.map((r) => stringWidth(r[c] ?? ""))),
    );
    if (nat.reduce((s, w) => s + w, 0) <= avail) return nat;
    const widths = new Array<number>(cols).fill(1);
    const rem = Math.max(0, avail - cols);
    const extra = nat.map((w) => Math.max(0, w - 1));
    const totEx = extra.reduce((s, w) => s + w, 0);
    if (totEx > 0 && rem > 0) {
        let used = 0;
        const rems = extra
            .map((e, i) => {
                const ex = (e / totEx) * rem;
                const wh = Math.min(e, Math.floor(ex));
                widths[i] += wh;
                used += wh;
                return { i, f: ex - wh };
            })
            .sort((a, b) => b.f - a.f);
        for (let left = rem - used, k = 0; left > 0 && k < rems.length; k += 1)
            if (widths[rems[k].i] < nat[rems[k].i]) {
                widths[rems[k].i] += 1;
                left -= 1;
            }
    }
    for (let sum = widths.reduce((a, w) => a + w, 0); sum > avail; sum -= 1) {
        let hi = 0;
        for (let c = 1; c < cols; c += 1) if (widths[c] > widths[hi]) hi = c;
        if (widths[hi] <= 1) break;
        widths[hi] -= 1;
    }
    return widths;
}

function renderTable(token: Tokens.Table, w: number, ansi: boolean): string[] {
    const cols = Math.max(token.header.length, ...token.rows.map((r) => r.length), 1);
    const norm = (row: readonly Tokens.TableCell[]) =>
        Array.from({ length: cols }, (_, c) => renderInlineTokens(row[c]?.tokens, ansi));
    const [nh, nb] = [norm(token.header), token.rows.map(norm)];
    const all = [nh, ...nb];
    const [padOh, cmpOh] = [3 * cols + 1, cols - 1];
    if (w < cmpOh + cols) return all.flatMap((r) => wrapAnsi(r.join(" | "), w, ansi));
    const padded = w >= padOh + cols;
    const cw = tableColWidths(all, cols, w - (padded ? padOh : cmpOh));
    const pipe = style("│", "2", ansi);
    const drawRow = (cells: readonly string[], isH: boolean) => {
        const wr = cells.map((cell, i) =>
            wrapAnsi(cell, cw[i], ansi).map((p) => {
                const s = isH ? style(p, "1", ansi) : p;
                return padRight(stringWidth(s) > cw[i] ? truncateAnsi(s, cw[i], ansi) : s, cw[i]);
            }),
        );
        const h = Math.max(1, ...wr.map((c) => c.length));
        return Array.from({ length: h }, (_, r) => {
            const sl = wr.map((c, i) => c[r] ?? " ".repeat(cw[i]));
            return padded ? `${pipe} ${sl.join(` ${pipe} `)} ${pipe}` : sl.join(pipe);
        });
    };
    const rule = (l: string, m: string, r: string) =>
        style(`${l}${cw.map((n) => "─".repeat(n + (padded ? 2 : 0))).join(m)}${r}`, "2", ansi);
    return [
        ...(padded ? [rule("┌", "┬", "┐")] : []),
        ...drawRow(nh, true),
        padded ? rule("├", "┼", "┤") : rule("", "┼", ""),
        ...nb.flatMap((r) => drawRow(r, false)),
        ...(padded ? [rule("└", "┴", "┘")] : []),
    ];
}

function renderTokens(
    tokens: readonly Token[],
    safeW: number,
    ansi: boolean,
    out: string[],
    depth = 0,
): void {
    const pushWrap = (s: string, fp = "", cp = "") => {
        for (const logical of s.split("\n")) out.push(...wrapAnsi(logical, safeW, ansi, fp, cp));
    };
    for (const tok of tokens) {
        switch (tok.type) {
            case "space":
                if (out.length > 0 && out[out.length - 1] !== "") out.push("");
                break;
            case "code": {
                const c = tok as Tokens.Code;
                const lang = c.lang?.trim() ?? "";
                const hdr = lang ? `─ ${lang} ` : "─ code ";
                const bar =
                    stringWidth(hdr) >= safeW
                        ? truncateAnsi(hdr, safeW, ansi)
                        : `${hdr}${"─".repeat(safeW - stringWidth(hdr))}`;
                out.push(style(bar, "2;36", ansi));
                const pad = safeW >= 4 ? "  " : "";
                for (const hl of highlightCodeBlock(c.text, lang, ansi))
                    out.push(...wrapAnsi(hl, safeW, ansi, pad, pad));
                out.push(style("─".repeat(safeW), "2", ansi));
                break;
            }
            case "heading": {
                const h = tok as Tokens.Heading;
                const sgr = h.depth === 1 ? "1;96" : h.depth === 2 ? "1;36" : "1;34";
                out.push(
                    ...wrapAnsi(renderInlineTokens(h.tokens, ansi), safeW, ansi).map((r) =>
                        style(r, sgr, ansi),
                    ),
                );
                break;
            }
            case "hr":
                out.push(style("─".repeat(safeW), "2", ansi));
                break;
            case "table":
                out.push(...renderTable(tok as Tokens.Table, safeW, ansi));
                break;
            case "blockquote": {
                const q = tok as Tokens.Blockquote;
                const pfx = style("│ ", "2;36", ansi);
                const inner: string[] = [];
                renderTokens(q.tokens, Math.max(1, safeW - 2), ansi, inner, depth + 1);
                for (const line of inner) out.push(`${pfx}${line}`);
                break;
            }
            case "list": {
                const list = tok as Tokens.List;
                const startNum = typeof list.start === "number" ? list.start : 1;
                list.items.forEach((item, idx) => {
                    const marker = list.ordered ? `${startNum + idx}.` : "•";
                    const ind = " ".repeat(
                        Math.min(depth * 2, Math.max(0, safeW - marker.length - 3)),
                    );
                    const checkPrefix = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
                    const fp = `${ind}${style(marker, "36", ansi)} `;
                    const cp = `${ind}${" ".repeat(marker.length + 1)}`;
                    const inlineParts = item.tokens.filter(
                        (t) => t.type !== "list" && t.type !== "checkbox" && t.type !== "space",
                    );
                    const nestedLists = item.tokens.filter((t) => t.type === "list");
                    const text = inlineParts
                        .map((t) =>
                            "tokens" in t && Array.isArray(t.tokens)
                                ? renderInlineTokens(t.tokens as Token[], ansi)
                                : "text" in t && typeof t.text === "string"
                                  ? t.text
                                  : t.raw,
                        )
                        .join("\n");
                    pushWrap(`${checkPrefix}${text}`, fp, cp);
                    if (nestedLists.length) renderTokens(nestedLists, safeW, ansi, out, depth + 1);
                });
                break;
            }
            case "paragraph":
                pushWrap(renderInlineTokens((tok as Tokens.Paragraph).tokens, ansi));
                break;
            case "text": {
                const t = tok as Tokens.Text;
                pushWrap(t.tokens?.length ? renderInlineTokens(t.tokens, ansi) : t.text);
                break;
            }
            case "html":
                pushWrap((tok as Tokens.HTML).raw.trimEnd());
                break;
            default:
                if ("raw" in tok && typeof tok.raw === "string" && tok.raw.trim())
                    pushWrap(tok.raw.trimEnd());
                break;
        }
    }
}

function renderMdRaw(markdown: string, safeW: number, ansi: boolean): string[] {
    const norm = markdown.replace(/\r\n?/gu, "\n");
    if (!norm.trim()) return [];
    const out: string[] = [];
    renderTokens(markedEngine.lexer(norm), safeW, ansi, out);
    return out;
}

export function renderMarkdownLines(
    markdown: string,
    width: number,
    options?: { readonly cacheKey?: object; readonly ansi?: boolean },
): readonly string[] {
    const [safeW, ansi, ck] = [
        Math.max(1, Math.floor(width)),
        useColor(options?.ansi),
        options?.cacheKey,
    ];
    if (!ck) return renderMdRaw(markdown, safeW, ansi);
    const map = mdCache.get(ck) ?? mdCache.set(ck, new Map()).get(ck)!;
    const key = `${safeW}:${ansi ? 1 : 0}:${markdown.length}:${fnv1aHash(markdown)}`;
    const hit = map.get(key);
    if (hit) return hit;
    const rendered = renderMdRaw(markdown, safeW, ansi);
    if (map.size >= MAX_CACHE) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, rendered);
    return rendered;
}

const DIFF_RULES =
    "diff --git :1;2|+++ :1;2|--- :1;2|index :2|new file mode:2|deleted file mode:2|rename from :2|rename to :2|@@:36|+:32|-:31"
        .split("|")
        .map((e) => e.split(":") as [string, string]);
export function renderUnifiedDiffLines(
    patch: string,
    width: number,
    options?: { readonly ansi?: boolean },
): readonly string[] {
    if (!patch) return [];
    const [safeW, ansi] = [Math.max(1, Math.floor(width)), useColor(options?.ansi)];
    return patch
        .replace(/\r\n?/gu, "\n")
        .split("\n")
        .flatMap((r) => {
            const s = DIFF_RULES.find(([p]) => r.startsWith(p))?.[1];
            return wrapAnsi(s ? style(r, s, ansi) : r, safeW, ansi);
        });
}
