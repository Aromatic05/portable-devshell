const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const MIN_CHUNK_CHARS = 64;

interface FenceState {
    readonly marker: string;
    readonly header: string;
}

function updateFenceState(line: string, current: FenceState | null): FenceState | null {
    const match = FENCE_OPEN_RE.exec(line);
    if (!match) return current;
    const marker = match[1]!;
    const info = match[2]!.trim();
    if (!current) {
        if (marker[0] === "`" && info.includes("`")) return current;
        return { marker, header: `${marker}${info.slice(0, 32)}` };
    }
    if (marker[0] === current.marker[0] && marker.length >= current.marker.length && !info) {
        return null;
    }
    return current;
}

function advanceFenceState(
    slice: string,
    start: FenceState | null,
    hasMore: boolean,
): FenceState | null {
    const lines = slice.split("\n");
    const count = hasMore && !slice.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;
    let state = start;
    for (let i = 0; i < count; i++) state = updateFenceState(lines[i]!, state);
    return state;
}

function findSplitIndex(text: string, limit: number): number {
    if (text.length <= limit) return text.length;
    const minCut = Math.max(1, Math.floor(limit * 0.4));
    const para = text.lastIndexOf("\n\n", limit);
    if (para >= minCut) return para + 2;
    const nl = text.lastIndexOf("\n", limit);
    if (nl >= minCut) return nl + 1;
    const sentence = Math.max(
        text.lastIndexOf(". ", limit),
        text.lastIndexOf("。", limit),
        text.lastIndexOf("! ", limit),
        text.lastIndexOf("? ", limit),
    );
    if (sentence >= minCut) return sentence + 1;
    const sp = text.lastIndexOf(" ", limit);
    if (sp >= minCut) return sp + 1;
    return limit;
}

/**
 * Splits Markdown text into chunks <= `maxChars` while preserving fenced code blocks:
 * if a split occurs inside an open fence, closes it at the end of the chunk and reopens
 * it with the original marker + info string at the start of the next chunk.
 */
export function chunkMarkdownFenceSafe(text: string, maxChars: number): string[] {
    const normalized = text.replace(/\r\n/gu, "\n").trim();
    if (!normalized) return [];
    const cap = Math.max(
        MIN_CHUNK_CHARS,
        Number.isFinite(maxChars) ? Math.trunc(maxChars) : MIN_CHUNK_CHARS,
    );
    if (normalized.length <= cap) return [normalized];

    const chunks: string[] = [];
    let remaining = normalized;
    let activeFence: FenceState | null = null;

    while (remaining.length > 0) {
        const prefix = activeFence ? `${activeFence.header}\n` : "";
        const closingReserve = activeFence ? activeFence.marker.length + 2 : 10;
        const budget = Math.max(16, cap - prefix.length - closingReserve);

        let cut = findSplitIndex(remaining, budget);
        const buildChunk = (end: number): { chunk: string; fenceAfter: FenceState | null } => {
            const slice = remaining.slice(0, end);
            const fenceAfter = advanceFenceState(slice, activeFence, end < remaining.length);
            const sep = slice.endsWith("\n") ? "" : "\n";
            const suffix = fenceAfter ? `${sep}${fenceAfter.marker}` : "";
            return { chunk: `${prefix}${slice}${suffix}`.trimEnd(), fenceAfter };
        };

        let { chunk, fenceAfter } = buildChunk(cut);
        while (chunk.length > cap && cut > 1) {
            cut = Math.max(1, cut - Math.max(1, chunk.length - cap));
            ({ chunk, fenceAfter } = buildChunk(cut));
        }

        if (chunk) chunks.push(chunk);
        const tail = remaining.slice(cut);
        remaining = fenceAfter ? tail.replace(/^\n/u, "") : tail.replace(/^\n+/u, "");
        activeFence = fenceAfter;
    }

    return chunks;
}
