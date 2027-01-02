import { spawn } from "node:child_process";

const CARD_WIDTH = 760;
const PAD_X = 28;
const PAD_Y = 24;
const CONTENT_WIDTH = CARD_WIDTH - PAD_X * 2;
const MAX_CARD_HEIGHT = 4800;

function escXml(s: string): string {
    return s
        .replace(/&/gu, "&amp;")
        .replace(/</gu, "&lt;")
        .replace(/>/gu, "&gt;")
        .replace(/"/gu, "&quot;");
}

function charCols(ch: string): number {
    const code = ch.codePointAt(0) ?? 0;
    if (
        (code >= 0x1100 && code <= 0x11ff) ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7af) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe10 && code <= 0xfe6f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        code >= 0x1f300
    ) {
        return 2;
    }
    return 1;
}

function wrapText(text: string, maxCols: number): string[] {
    if (!text) return [""];
    const out: string[] = [];
    let cur = "";
    let cols = 0;
    for (const ch of text) {
        const w = charCols(ch);
        if (cols + w > maxCols && cur) {
            out.push(cur);
            cur = ch === " " ? "" : ch;
            cols = ch === " " ? 0 : w;
        } else {
            cur += ch;
            cols += w;
        }
    }
    if (cur || out.length === 0) out.push(cur);
    return out;
}

function stripInlineMd(line: string): string {
    return line
        .replace(/!\[([^\]]*)\]\([^)]+\)/gu, "[$1]")
        .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)")
        .replace(/\*\*([^*]+)\*\*/gu, "$1")
        .replace(/__([^_]+)__/gu, "$1")
        .replace(/`([^`]+)`/gu, "$1");
}

/** Heuristic: long text, Markdown tables, or large code blocks read far better as an image card in IM. */
export function shouldAutoRenderCard(text: string): boolean {
    if (text.length >= 900) return true;
    const lines = text.split("\n");
    if (lines.length >= 24) return true;
    if (/^\|.+\|\s*\n\|[\s:|-]+\|/mu.test(text)) return true;
    const codeBlocks = text.match(/```[\s\S]*?```/gu) ?? [];
    if (codeBlocks.some((b) => b.split("\n").length >= 14)) return true;
    return false;
}

export function buildCardCaption(text: string, explicitCaption?: string): string {
    if (explicitCaption?.trim()) return explicitCaption.trim();
    const firstLine = text
        .split("\n")
        .map((l) => stripInlineMd(l.replace(/^#+\s*/u, "").trim()))
        .find((l) => l && !l.startsWith("```") && !l.startsWith("|---"));
    const snippet = firstLine ? firstLine.slice(0, 100) : "详细回复";
    return `${snippet}${firstLine && firstLine.length > 100 ? "…" : ""}（详见长图）`;
}

function buildMarkdownSvg(markdown: string, title?: string): string {
    const els: string[] = [];
    let y = PAD_Y;
    const fontSans = "'Noto Sans CJK SC', 'JetBrains Maple Mono', 'Microsoft YaHei', sans-serif";
    const fontMono = "'JetBrains Maple Mono', 'Noto Sans Mono CJK SC', monospace";

    if (title?.trim()) {
        els.push(
            `<text x="${PAD_X}" y="${y + 15}" fill="#79c0ff" font-family="${fontSans}" font-size="13" font-weight="600">${escXml(title.trim().slice(0, 64))}</text>`,
        );
        y += 28;
        els.push(
            `<line x1="${PAD_X}" y1="${y}" x2="${CARD_WIDTH - PAD_X}" y2="${y}" stroke="#30363d" stroke-width="1"/>`,
        );
        y += 16;
    }

    const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
    let i = 0;
    while (i < lines.length && y < MAX_CARD_HEIGHT - 80) {
        const raw = lines[i]!;
        const trimmed = raw.trim();

        // Fenced code block
        if (trimmed.startsWith("```")) {
            const lang = trimmed.slice(3).trim();
            const codeLines: string[] = [];
            i++;
            while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
                for (const wl of wrapText(lines[i]!, 76)) codeLines.push(wl);
                i++;
            }
            if (i < lines.length) i++;
            const boxH = Math.max(36, codeLines.length * 19 + (lang ? 34 : 20));
            els.push(
                `<rect x="${PAD_X}" y="${y}" width="${CONTENT_WIDTH}" height="${boxH}" rx="8" fill="#161b22" stroke="#30363d" stroke-width="1"/>`,
            );
            let cy = y + 18;
            if (lang) {
                els.push(
                    `<text x="${PAD_X + 12}" y="${cy}" fill="#8b949e" font-family="${fontMono}" font-size="11">${escXml(lang)}</text>`,
                );
                cy += 18;
            }
            for (const cl of codeLines) {
                els.push(
                    `<text x="${PAD_X + 12}" y="${cy}" fill="#e6edf3" font-family="${fontMono}" font-size="13" xml:space="preserve">${escXml(cl)}</text>`,
                );
                cy += 19;
            }
            y += boxH + 12;
            continue;
        }

        // Markdown table
        if (
            trimmed.startsWith("|") &&
            i + 1 < lines.length &&
            /^\|[\s:|-]+\|?$/u.test(lines[i + 1]!.trim())
        ) {
            const parseRow = (r: string) =>
                r
                    .trim()
                    .replace(/^\||\|$/gu, "")
                    .split("|")
                    .map((c) => stripInlineMd(c.trim()));
            const rows: string[][] = [parseRow(raw)];
            i += 2;
            while (i < lines.length && lines[i]!.trim().startsWith("|")) {
                rows.push(parseRow(lines[i]!));
                i++;
            }
            const colCount = Math.max(1, ...rows.map((r) => r.length));
            const colW = CONTENT_WIDTH / colCount;
            const maxCellCols = Math.max(8, Math.floor((colW - 16) / 7.5));
            let ty = y;
            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const cells = rows[rIdx]!;
                const wrapped = Array.from({ length: colCount }, (_, c) =>
                    wrapText(cells[c] ?? "", maxCellCols),
                );
                const maxLines = Math.max(1, ...wrapped.map((w) => w.length));
                const rowH = maxLines * 19 + 14;
                const fill = rIdx === 0 ? "#1f2937" : rIdx % 2 === 1 ? "#11161f" : "#0d1117";
                els.push(
                    `<rect x="${PAD_X}" y="${ty}" width="${CONTENT_WIDTH}" height="${rowH}" fill="${fill}" stroke="#30363d" stroke-width="1"/>`,
                );
                for (let c = 0; c < colCount; c++) {
                    const cx = PAD_X + c * colW;
                    if (c > 0) {
                        els.push(
                            `<line x1="${cx}" y1="${ty}" x2="${cx}" y2="${ty + rowH}" stroke="#30363d" stroke-width="1"/>`,
                        );
                    }
                    const weight = rIdx === 0 ? "600" : "400";
                    const color = rIdx === 0 ? "#f0f6fc" : "#d0d7de";
                    wrapped[c]!.forEach((ln, li) => {
                        els.push(
                            `<text x="${cx + 8}" y="${ty + 18 + li * 19}" fill="${color}" font-family="${fontSans}" font-size="13" font-weight="${weight}">${escXml(ln)}</text>`,
                        );
                    });
                }
                ty += rowH;
            }
            y = ty + 12;
            continue;
        }

        // Heading
        const hMatch = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
        if (hMatch) {
            const level = hMatch[1]!.length;
            const size = level === 1 ? 20 : level === 2 ? 17 : 15;
            const wrapped = wrapText(
                stripInlineMd(hMatch[2]!),
                Math.floor(CONTENT_WIDTH / (size * 0.56)),
            );
            y += 6;
            for (const wl of wrapped) {
                els.push(
                    `<text x="${PAD_X}" y="${y + size}" fill="#f0f6fc" font-family="${fontSans}" font-size="${size}" font-weight="700">${escXml(wl)}</text>`,
                );
                y += size + 8;
            }
            y += 4;
            i++;
            continue;
        }

        // Blank line
        if (!trimmed) {
            y += 10;
            i++;
            continue;
        }

        // Blockquote or list or normal paragraph
        const isQuote = trimmed.startsWith("> ");
        const clean = stripInlineMd(isQuote ? trimmed.slice(2) : raw);
        const indent = isQuote ? 14 : 0;
        const wrapped = wrapText(clean, Math.floor((CONTENT_WIDTH - indent) / 8.2));
        const startY = y;
        for (const wl of wrapped) {
            els.push(
                `<text x="${PAD_X + indent}" y="${y + 16}" fill="${isQuote ? "#8b949e" : "#e6edf3"}" font-family="${fontSans}" font-size="14.5">${escXml(wl)}</text>`,
            );
            y += 22;
        }
        if (isQuote) {
            els.push(
                `<rect x="${PAD_X}" y="${startY + 2}" width="3" height="${Math.max(18, y - startY - 4)}" rx="1.5" fill="#58a6ff"/>`,
            );
        }
        i++;
    }

    if (i < lines.length) {
        els.push(
            `<text x="${PAD_X}" y="${y + 16}" fill="#8b949e" font-family="${fontSans}" font-size="12">… (内容较长，已截断，完整内容见 Harness 会话)</text>`,
        );
        y += 24;
    }

    const totalH = Math.min(MAX_CARD_HEIGHT, Math.max(100, y + PAD_Y));
    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${totalH}" viewBox="0 0 ${CARD_WIDTH} ${totalH}">`,
        `<rect width="100%" height="100%" rx="12" fill="#0d1117"/>`,
        `<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${totalH - 2}" rx="11" fill="none" stroke="#30363d" stroke-width="1"/>`,
        ...els,
        "</svg>",
    ].join("\n");
}

/** Rasterize Markdown into a crisp 2x PNG card via `rsvg-convert`; returns undefined if unavailable. */
export async function renderMarkdownCardPng(
    markdown: string,
    title?: string,
): Promise<Uint8Array | undefined> {
    const svg = buildMarkdownSvg(markdown, title);
    return new Promise((resolve) => {
        const proc = spawn("rsvg-convert", ["--format=png", "--zoom=2"], {
            stdio: ["pipe", "pipe", "ignore"],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (val: Uint8Array | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
        };
        const timer = setTimeout(() => {
            proc.kill("SIGKILL");
            finish(undefined);
        }, 6_000);
        proc.on("error", () => finish(undefined));
        proc.stdout.on("data", (d: Buffer) => chunks.push(d));
        proc.on("close", (code) => {
            if (code !== 0 || chunks.length === 0) return finish(undefined);
            finish(new Uint8Array(Buffer.concat(chunks)));
        });
        proc.stdin.end(svg, "utf8");
    });
}
