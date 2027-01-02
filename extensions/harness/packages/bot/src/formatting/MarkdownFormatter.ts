import type { AdapterFormatMode } from "../adapters/ChannelAdapter.js";

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:)/iu;

function escapeHtml(raw: string): string {
    return raw.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function escapeAttr(raw: string): string {
    return escapeHtml(raw).replace(/"/gu, "&quot;");
}

function formatInlineHtml(text: string): string {
    let sentinel = "\uE000";
    while (text.includes(sentinel)) sentinel += "\uE001";

    const slots: string[] = [];
    const stash = (html: string): string => `${sentinel}${slots.push(html) - 1}${sentinel}`;

    let out = text.replace(/`([^`\n]+)`/gu, (_m, code: string) => {
        return stash(`<code>${escapeHtml(code)}</code>`);
    });

    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, (_m, label: string, url: string) => {
        const safeLabel = escapeHtml(label);
        if (!SAFE_URL_RE.test(url)) return stash(`${safeLabel} (${escapeHtml(url)})`);
        return stash(`<a href="${escapeAttr(url)}">${safeLabel}</a>`);
    });

    out = escapeHtml(out);
    out = out.replace(/\*\*([^*\n]+)\*\*/gu, "<b>$1</b>");
    out = out.replace(/__([^_\n]+)__/gu, "<b>$1</b>");
    out = out.replace(/~~([^~\n]+)~~/gu, "<s>$1</s>");
    out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/gu, "<i>$1</i>");
    const restoreRe = new RegExp(`${sentinel}(\\d+)${sentinel}`, "gu");
    out = out.replace(restoreRe, (_m, idx: string) => slots[Number(idx)] ?? "");
    return out;
}

function formatPlain(markdown: string): string {
    return markdown
        .replace(/\r\n/gu, "\n")
        .replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*\n?/gmu, "")
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, "$1 ($2)")
        .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
        .replace(/__([^_\n]+)__/gu, "$1")
        .replace(/~~([^~\n]+)~~/gu, "$1")
        .replace(/`([^`\n]+)`/gu, "$1")
        .trim();
}

function formatHtml(markdown: string, allowHeadings: boolean): string {
    const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
    const out: string[] = [];
    let inFence: { marker: string; lang: string; buf: string[] } | null = null;
    let tableBuf: string[] = [];

    const flushTable = (): void => {
        if (!tableBuf.length) return;
        out.push(`<pre>${escapeHtml(tableBuf.join("\n"))}</pre>`);
        tableBuf = [];
    };

    for (const line of lines) {
        if (inFence) {
            const closeRe = new RegExp(
                `^ {0,3}${inFence.marker[0]}{${inFence.marker.length},}\\s*$`,
                "u",
            );
            if (closeRe.test(line)) {
                const body = escapeHtml(inFence.buf.join("\n"));
                const cls = inFence.lang
                    ? ` class="language-${escapeAttr(inFence.lang.replace(/[^a-zA-Z0-9_+-]/gu, ""))}"`
                    : "";
                out.push(`<pre><code${cls}>${body}</code></pre>`);
                inFence = null;
            } else {
                inFence.buf.push(line);
            }
            continue;
        }

        const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
        if (fenceMatch && !(fenceMatch[1]![0] === "`" && fenceMatch[2]!.includes("`"))) {
            flushTable();
            inFence = { marker: fenceMatch[1]!, lang: fenceMatch[2]!.trim(), buf: [] };
            continue;
        }

        if (/^\s*\|.+\|\s*$/u.test(line)) {
            tableBuf.push(line);
            continue;
        }
        flushTable();

        const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(line);
        if (headingMatch) {
            const level = Math.min(3, headingMatch[1]!.length);
            const inner = formatInlineHtml(headingMatch[2]!.trim());
            out.push(allowHeadings ? `<h${level}>${inner}</h${level}>` : `<b>${inner}</b>`);
            continue;
        }

        const quoteMatch = /^>\s?(.*)$/u.exec(line);
        if (quoteMatch) {
            out.push(`<blockquote>${formatInlineHtml(quoteMatch[1]!)}</blockquote>`);
            continue;
        }

        out.push(formatInlineHtml(line));
    }

    flushTable();
    if (inFence) {
        out.push(`<pre><code>${escapeHtml(inFence.buf.join("\n"))}</code></pre>`);
    }
    return out.join("\n");
}

export function formatForPlatform(markdown: string, mode: AdapterFormatMode): string {
    if (mode === "plain") return formatPlain(markdown);
    return formatHtml(markdown, mode === "matrix_html");
}
