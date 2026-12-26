import stringWidth from "string-width";
import { splitComposerGraphemes } from "./ComposerState.js";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const MAX_CACHE = 16;
const mdCache = new WeakMap<object, Map<string, readonly string[]>>();
const useColor = (explicit?: boolean) =>
    explicit ?? !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "");
const style = (t: string, sgr: string, ansi: boolean) =>
    !ansi || !t ? t : `${ESC}[${sgr}m${t}${RESET}`;
const fnv1aHash = (text: string) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16);
};

type Tok = { readonly a: boolean; readonly v: string; readonly w: number };
function tokenizeAnsi(text: string): Tok[] {
    const out: Tok[] = [];
    ANSI_SGR_RE.lastIndex = 0;
    let last = 0;
    const pushPlain = (seg: string) => {
        for (const v of splitComposerGraphemes(seg))
            out.push({ a: false, v, w: Math.max(0, stringWidth(v)) });
    };
    let m: RegExpExecArray | null;
    while ((m = ANSI_SGR_RE.exec(text)) !== null) {
        if (m.index > last) pushPlain(text.slice(last, m.index));
        out.push({ a: true, v: m[0], w: 0 });
        last = m.index + m[0].length;
    }
    if (last < text.length) pushPlain(text.slice(last));
    return out;
}
const updSgr = (active: string[], sgr: string) => {
    if (sgr === RESET || sgr === `${ESC}[m`) active.length = 0;
    else active.push(sgr);
};
const isWs = (t: Tok) => !t.a && /^\s+$/u.test(t.v);
const trimEndWs = (ts: Tok[]) => {
    while (ts.length && isWs(ts[ts.length - 1])) ts.pop();
};

function truncateAnsi(line: string, maxW: number, ansi: boolean): string {
    const w = Math.max(0, Math.floor(maxW));
    if (!w) return "";
    if (stringWidth(line) <= w) return line;
    if (w === 1) return "…";
    const sgr: string[] = [];
    let [out, used] = ["", 0];
    for (const t of tokenizeAnsi(line)) {
        if (t.a) {
            out += t.v;
            updSgr(sgr, t.v);
        } else if (used + t.w <= w - 1) {
            out += t.v;
            used += t.w;
        } else break;
    }
    return `${out}…${ansi && sgr.length ? RESET : ""}`;
}

export function wrapAnsi(
    line: string,
    maxW: number,
    ansi = true,
    firstPfx = "",
    contPfx = "",
): string[] {
    const safeW = Math.max(1, Math.floor(maxW));
    const fit = (p: string) =>
        stringWidth(p) >= safeW ? truncateAnsi(p, Math.max(0, safeW - 1), ansi) : p;
    const [fp, cp] = [fit(firstPfx), fit(contPfx)];
    const [fb, cb] = [Math.max(1, safeW - stringWidth(fp)), Math.max(1, safeW - stringWidth(cp))];
    const toks = tokenizeAnsi(line.replace(/\t/gu, "    "));
    if (!toks.length) return [fp];
    const [lines, sgr]: [string[], string[]] = [[], []];
    let [cur, curW, first]: [Tok[], number, boolean] = [[], 0, true];
    const bud = () => (first ? fb : cb);
    const sgrToks = (ss: readonly string[]): Tok[] =>
        ansi ? ss.map((v) => ({ a: true, v, w: 0 })) : [];
    const flush = (ts: readonly Tok[], ss: readonly string[]) => {
        lines.push(
            `${first ? fp : cp}${ts.map((x) => x.v).join("")}${ansi && ss.length ? RESET : ""}`,
        );
        first = false;
    };
    for (const t of toks) {
        if (t.a) {
            cur.push(t);
            updSgr(sgr, t.v);
            continue;
        }
        if (curW + t.w <= bud() || !curW) {
            const c = t.w <= bud() ? t : { a: false, v: "…", w: 1 };
            cur.push(c);
            curW += c.w;
            continue;
        }
        if (isWs(t)) {
            trimEndWs(cur);
            flush(cur, sgr);
            [cur, curW] = [sgrToks(sgr), 0];
            continue;
        }
        let brk = -1;
        for (let i = 0, vis = false; i < cur.length; i += 1)
            if (!cur[i].a) {
                if (isWs(cur[i])) {
                    if (vis) brk = i;
                } else vis = true;
            }
        if (brk !== -1) {
            const [head, tail] = [cur.slice(0, brk), cur.slice(brk + 1)];
            const tailW = tail.reduce((s, x) => s + x.w, 0);
            if (tailW + t.w <= cb) {
                const hs: string[] = [];
                for (const h of head) if (h.a) updSgr(hs, h.v);
                trimEndWs(head);
                flush(head, hs);
                [cur, curW] = [[...sgrToks(hs), ...tail, t], tailW + t.w];
                continue;
            }
        }
        flush(cur, sgr);
        const c = t.w <= bud() ? t : { a: false, v: "…", w: 1 };
        [cur, curW] = [[...sgrToks(sgr), c], c.w];
    }
    flush(cur, sgr);
    return lines;
}

const padRight = (line: string, w: number) => {
    const v = stringWidth(line);
    return v >= w ? line : `${line}${" ".repeat(w - v)}`;
};
const fmtInline = (text: string, ansi: boolean) =>
    text
        .split(/(`[^`]+`)/gu)
        .map((p) => {
            if (p.startsWith("`") && p.endsWith("`") && p.length >= 2)
                return style(p.slice(1, -1), "33", ansi);
            return p
                .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, (_m, l: string, u: string) =>
                    ansi ? `${ESC}[4;36m${l}${RESET} ${ESC}[2m(${u})${RESET}` : `${l} (${u})`,
                )
                .replace(/\*\*([^*]+)\*\*/gu, ansi ? `${ESC}[1m$1${ESC}[22m` : "$1")
                .replace(/__([^_]+)__/gu, ansi ? `${ESC}[1m$1${ESC}[22m` : "$1")
                .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/gu, ansi ? `${ESC}[3m$1${ESC}[23m` : "$1");
        })
        .join("");

const CODE_KW = new Set(
    "abstract as async await break case catch class const continue def default delete do elif else enum export extends false False finally fn for from function if impl implements import in interface lambda let match mod mut new None null of package pass private protected pub public readonly return static struct super switch this throw true True try type typeof undefined use var void while with yield SELECT FROM WHERE INSERT UPDATE DELETE CREATE TABLE".split(
        " ",
    ),
);
const HASH_LANGS = new Set("py python sh bash zsh shell yaml yml toml rb ruby".split(" "));

function highlightCode(line: string, lang: string, ansi: boolean): string {
    if (!ansi || !line) return line;
    const hash = HASH_LANGS.has(lang.toLowerCase());
    let [out, i] = ["", 0];
    while (i < line.length) {
        const ch = line[i];
        if ((ch === "/" && line[i + 1] === "/") || (hash && ch === "#"))
            return out + style(line.slice(i), "2;90", true);
        if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < line.length) {
                if (line[j] === "\\" && j + 1 < line.length) j += 2;
                else if (line[j++] === ch) break;
            }
            out += style(line.slice(i, j), "32", true);
            i = j;
        } else if (/[0-9]/u.test(ch) && (i === 0 || !/[A-Za-z0-9_]/u.test(line[i - 1]))) {
            const m = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/u.exec(line.slice(i));
            out += m ? style(m[0], "33", true) : ch;
            i += m ? m[0].length : 1;
        } else if (/[A-Za-z_]/u.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_]/u.test(line[j])) j += 1;
            const w = line.slice(i, j);
            out += CODE_KW.has(w) ? style(w, "35", true) : w;
            i = j;
        } else out += line[i++];
    }
    return out;
}

const isTableSep = (line: string) => {
    const t = line.trim();
    if (!t.includes("|") || !t.includes("-")) return false;
    const cells = t.replace(/^\|/u, "").replace(/\|$/u, "").split("|");
    return cells.length > 0 && cells.every((c) => /^\s*:?-{1,}:?\s*$/u.test(c));
};
function parseTableRow(line: string): string[] {
    const t = line
        .trim()
        .replace(/^\|/u, "")
        .replace(/(?<!\\)\|$/u, "");
    const cells: string[] = [];
    let cur = "";
    for (let i = 0; i < t.length; i += 1) {
        if (t[i] === "\\" && t[i + 1] === "|") [cur, i] = [cur + "|", i + 1];
        else if (t[i] === "|") {
            cells.push(cur.trim());
            cur = "";
        } else cur += t[i];
    }
    cells.push(cur.trim());
    return cells;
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

function renderTable(
    hdr: readonly string[],
    body: readonly (readonly string[])[],
    w: number,
    ansi: boolean,
) {
    const cols = Math.max(hdr.length, ...body.map((r) => r.length), 1);
    const norm = (r: readonly string[]) =>
        Array.from({ length: cols }, (_, c) => fmtInline(r[c] ?? "", ansi));
    const [nh, nb] = [norm(hdr), body.map(norm)];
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

function renderMdRaw(markdown: string, safeW: number, ansi: boolean): string[] {
    const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
    const out: string[] = [];
    const pushWrap = (s: string, fp = "", cp = "") => out.push(...wrapAnsi(s, safeW, ansi, fp, cp));
    for (let i = 0; i < lines.length; i += 1) {
        const [line, trim] = [lines[i], lines[i].trim()];
        if (!trim) {
            out.push("");
            continue;
        }
        const fence = /^(`{3,}|~{3,})\s*([^\s`~]*)/u.exec(trim);
        if (fence) {
            const closeRe = new RegExp(`^${fence[1][0]}{${fence[1].length},}\\s*$`, "u");
            const lang = fence[2] ?? "";
            const hdr = lang ? `─ ${lang} ` : "─ code ";
            const bar =
                stringWidth(hdr) >= safeW
                    ? truncateAnsi(hdr, safeW, ansi)
                    : `${hdr}${"─".repeat(safeW - stringWidth(hdr))}`;
            out.push(style(bar, "2;36", ansi));
            const pad = safeW >= 4 ? "  " : "";
            for (i += 1; i < lines.length && !closeRe.test(lines[i].trim()); i += 1)
                pushWrap(highlightCode(lines[i], lang, ansi), pad, pad);
            out.push(style("─".repeat(safeW), "2", ansi));
            continue;
        }
        const h = /^(#{1,6})\s+(.+)$/u.exec(trim);
        if (h) {
            const sgr = h[1].length === 1 ? "1;96" : h[1].length === 2 ? "1;36" : "1;34";
            out.push(
                ...wrapAnsi(fmtInline(h[2].trim(), ansi), safeW, ansi).map((r) =>
                    style(r, sgr, ansi),
                ),
            );
            continue;
        }
        if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trim)) {
            out.push(style("─".repeat(safeW), "2", ansi));
            continue;
        }
        if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
            const hdr = parseTableRow(line);
            const body: string[][] = [];
            for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i += 1)
                body.push(parseTableRow(lines[i]));
            i -= 1;
            out.push(...renderTable(hdr, body, safeW, ansi));
            continue;
        }
        if (trim.startsWith(">")) {
            const pfx = style("│ ", "2;36", ansi);
            pushWrap(fmtInline(trim.replace(/^>\s?/u, ""), ansi), pfx, pfx);
            continue;
        }
        const list = /^(\s*)(?:([-*+])|(\d+[.)]))\s+(.+)$/u.exec(line);
        if (list) {
            const marker = list[3] ?? "•";
            const ind = " ".repeat(
                Math.min(list[1].length, Math.max(0, safeW - marker.length - 3)),
            );
            pushWrap(
                fmtInline(list[4], ansi),
                `${ind}${style(marker, "36", ansi)} `,
                `${ind}${" ".repeat(marker.length + 1)}`,
            );
            continue;
        }
        pushWrap(fmtInline(line, ansi));
    }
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

const DIFF_RULES: readonly (readonly [string, string])[] = [
    ["diff --git ", "1;2"],
    ["+++ ", "1;2"],
    ["--- ", "1;2"],
    ["index ", "2"],
    ["new file mode", "2"],
    ["deleted file mode", "2"],
    ["rename from ", "2"],
    ["rename to ", "2"],
    ["@@", "36"],
    ["+", "32"],
    ["-", "31"],
];
export function renderUnifiedDiffLines(
    patch: string,
    width: number,
    options?: { readonly ansi?: boolean },
): readonly string[] {
    if (!patch) return [];
    const safeW = Math.max(1, Math.floor(width));
    const ansi = useColor(options?.ansi);
    return patch
        .replace(/\r\n?/gu, "\n")
        .split("\n")
        .flatMap((r) => {
            const s = DIFF_RULES.find(([p]) => r.startsWith(p))?.[1];
            return wrapAnsi(s ? style(r, s, ansi) : r, safeW, ansi);
        });
}
