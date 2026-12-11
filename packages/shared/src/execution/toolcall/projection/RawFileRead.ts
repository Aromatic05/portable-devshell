import type { JsonValue } from "../../../types/Json.js";

/** Clip at a line boundary and resume the original window using an exact `:raw` selector. */
export function clipRawFileRead(
    content: string,
    window: JsonValue | undefined,
    budget: number,
    measure: (text: string) => number,
): { text: string; nextSelector: string } | undefined {
    if (typeof window !== "string") return undefined;
    const match = /^((?:\d+-\d+,)*\d+-\d+):raw(;next=\d+(?::raw)?)?$/u.exec(window);
    if (!match) return undefined;

    const lines = content.split("\n");
    let kept = 0;
    let used = 0;
    for (const line of lines) {
        const size = measure(line) + Number(kept > 0);
        if (used + size > budget) break;
        used += size;
        kept += 1;
    }
    if (kept === 0 || kept === lines.length) return undefined;

    let skip = kept;
    const ranges: string[] = [];
    for (const range of match[1]!.split(",")) {
        const [start = 0, end = 0] = range.split("-").map(Number);
        const count = end - start + 1;
        if (skip < count) ranges.push(`${start + skip}-${end}`);
        skip = Math.max(0, skip - count);
    }
    if (ranges.length === 0) return undefined;
    return {
        text: lines.slice(0, kept).join("\n"),
        nextSelector: `${ranges.join(",")}:raw${match[2] ?? ""}`,
    };
}
