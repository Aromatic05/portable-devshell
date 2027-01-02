export const MAX_QUOTE_CHARS = 4_000;

export function countLines(raw: string): number {
    let lines = 1;
    for (let i = 0; i < raw.length; i += 1) {
        if (raw.charCodeAt(i) === 10) lines += 1;
    }
    return lines;
}

export function formatLineRange(startLine: number, endLine: number, compact = false): string {
    if (startLine === endLine) return `L${startLine}`;
    return compact ? `L${startLine}-${endLine}` : `L${startLine}-L${endLine}`;
}

export function formatFencedQuote(raw: string, lang = "", maxChars = MAX_QUOTE_CHARS): string {
    const truncated =
        Number.isFinite(maxChars) && raw.length > maxChars && raw.slice(maxChars).trim().length > 0;
    const body = (truncated ? raw.slice(0, maxChars) : raw).trimEnd();
    const clipped = truncated ? `${body}\n… (truncated)` : body;
    let fenceLen = 3;
    for (const m of clipped.matchAll(/`{3,}/gu)) {
        if (m[0].length >= fenceLen) fenceLen = m[0].length + 1;
    }
    const fence = "`".repeat(fenceLen);
    return `${fence}${lang}\n${clipped}\n${fence}`;
}

export function formatQuotePreview(raw: string): string {
    const stripped = raw
        .trim()
        .replace(/^`{3,}[^\n]*\n?/u, "")
        .replace(/\n?`{3,}$/u, "")
        .replace(/\s+/gu, " ")
        .trim();
    return stripped || raw.trim();
}

export function focusComposerInput(moveCursorToEnd = false): void {
    if (typeof document === "undefined") return;
    const el = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
    if (!el) return;
    el.focus();
    if (moveCursorToEnd) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
    }
}

export interface SelectedLineRange {
    readonly text: string;
    readonly startLine: number;
    readonly endLine: number;
}

export function getSelectedLineRange(
    container: HTMLElement,
    selection: Selection | null,
): SelectedLineRange | null {
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
        return null;
    }
    const raw = selection.toString();
    if (!raw.trim()) return null;
    const preRange = document.createRange();
    preRange.selectNodeContents(container);
    preRange.setEnd(range.startContainer, range.startOffset);
    const startLine = countLines(preRange.toString());
    const cleaned = raw.replace(/\r?\n$/u, "");
    const endLine = startLine + Math.max(0, countLines(cleaned) - 1);
    const text =
        cleaned.length > MAX_QUOTE_CHARS + 1 ? cleaned.slice(0, MAX_QUOTE_CHARS + 1) : cleaned;
    return { text, startLine, endLine };
}
