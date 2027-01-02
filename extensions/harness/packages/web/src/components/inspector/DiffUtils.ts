import type {
    DiffComment,
    GitConflictOperation,
    GitDiffFile,
    LinkedPr,
    PrCheckItem,
} from "@portable-devshell/harness-contracts";

import type { ParsedDiffLine } from "../../lib/format.js";

export const CHECKPOINT_REF_PREFIX = "refs/harness/checkpoints/";
const VIEWED_STORAGE_KEY = "harness:diff-viewed:v1";
const MAX_VIEWED_SESSIONS = 30;
const MAX_VIEWED_FILES_PER_SESSION = 200;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u;

export const isCheckpointRef = (ref: string): boolean => ref.startsWith(CHECKPOINT_REF_PREFIX);
export const isSafeHttpUrl = (url?: string): boolean =>
    typeof url === "string" && /^https?:\/\//iu.test(url.trim());

/** Extracts a minimal self-contained unified patch for a single hunk within `filePatch`. */
export function buildHunkPatch(filePatch: string, hunkIndex: number): string | undefined {
    if (!filePatch.trim() || hunkIndex < 0) return undefined;
    const rawLines = filePatch.replace(/\r\n/gu, "\n").split("\n");
    if (rawLines.at(-1) === "") rawLines.pop();
    if (rawLines.some((l) => l === "... [diff truncated]")) return undefined;

    const hunkStarts: number[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
        if (HUNK_HEADER_RE.test(rawLines[i]!)) hunkStarts.push(i);
    }
    if (hunkIndex >= hunkStarts.length) return undefined;

    const header = rawLines.slice(0, hunkStarts[0]!);
    if (!header.some((l) => l.startsWith("--- ")) || !header.some((l) => l.startsWith("+++ "))) {
        return undefined;
    }
    const start = hunkStarts[hunkIndex]!;
    const end = hunkStarts[hunkIndex + 1] ?? rawLines.length;
    return `${[...header, ...rawLines.slice(start, end)].join("\n")}\n`;
}

/** Captures the raw code lines covered by `[lineStart, lineEnd]` on `side` for review comments. */
export function extractDiffExcerpt(
    lines: readonly ParsedDiffLine[],
    lineStart: number,
    lineEnd: number,
    side: "old" | "new",
    maxChars = 2000,
): string {
    const lo = Math.min(lineStart, lineEnd);
    const hi = Math.max(lineStart, lineEnd);
    const picked: string[] = [];
    for (const line of lines) {
        const num = side === "old" ? line.oldLine : line.newLine;
        const kindOk =
            side === "old"
                ? line.kind === "del" || line.kind === "context"
                : line.kind === "add" || line.kind === "context";
        if (!kindOk || num === undefined || num < lo || num > hi) continue;
        const pfx = line.content[0];
        picked.push(
            pfx === "+" || pfx === "-" || pfx === " " ? line.content.slice(1) : line.content,
        );
    }
    const joined = picked.join("\n");
    return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

/** Tiny deterministic 32-bit FNV-1a hash for auto-invalidating per-file Viewed state. */
export function fnv1aHash(input: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
}

export function computeFilePatchHash(
    file: Pick<GitDiffFile, "patch" | "status" | "additions" | "deletions">,
): string {
    return fnv1aHash(file.patch ?? `${file.status}:${file.additions}:${file.deletions}`);
}

interface ViewedStoreEntry {
    readonly ts: number;
    readonly files: Record<string, string>;
}

function readViewedStore(): Record<string, ViewedStoreEntry> {
    try {
        const raw = globalThis.localStorage?.getItem(VIEWED_STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out: Record<string, ViewedStoreEntry> = {};
        for (const [sid, entry] of Object.entries(parsed as Record<string, unknown>)) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            if (typeof rec.ts !== "number" || !rec.files || typeof rec.files !== "object") continue;
            const files: Record<string, string> = {};
            for (const [k, v] of Object.entries(rec.files as Record<string, unknown>)) {
                if (typeof v === "string") files[k] = v;
            }
            out[sid] = { ts: rec.ts, files };
        }
        return out;
    } catch {
        return {};
    }
}

export function loadViewedMap(sessionId: string): Record<string, string> {
    return { ...(readViewedStore()[sessionId]?.files ?? {}) };
}

export function saveViewedMap(sessionId: string, map: Readonly<Record<string, string>>): void {
    try {
        const store = readViewedStore();
        const entries = Object.entries(map).slice(-MAX_VIEWED_FILES_PER_SESSION);
        if (entries.length === 0) {
            delete store[sessionId];
        } else {
            store[sessionId] = { ts: Date.now(), files: Object.fromEntries(entries) };
        }
        const bounded = Object.fromEntries(
            Object.entries(store)
                .sort(([, a], [, b]) => b.ts - a.ts)
                .slice(0, MAX_VIEWED_SESSIONS),
        );
        globalThis.localStorage?.setItem(VIEWED_STORAGE_KEY, JSON.stringify(bounded));
    } catch {
        // Ignore quota / privacy-mode errors.
    }
}

export function formatLineRangeLabel(lineStart: number, lineEnd?: number): string {
    return lineEnd !== undefined && lineEnd > lineStart
        ? `${lineStart}-${lineEnd}`
        : `${lineStart}`;
}

export function formatReviewCommentsPrompt(comments: readonly DiffComment[]): string {
    return comments
        .map((c) => {
            const loc = `${c.filePath}:${formatLineRangeLabel(c.lineStart, c.lineEnd)}`;
            const side = c.side ? ` (${c.side})` : "";
            const fence = c.excerpt?.includes("```") ? "````" : "```";
            const excerpt = c.excerpt
                ? `\n  ${fence}\n${c.excerpt
                      .split(/\r?\n/u)
                      .map((l) => `  ${l}`)
                      .join("\n")}\n  ${fence}`
                : "";
            return `- ${loc}${side} — ${c.body}${excerpt}`;
        })
        .join("\n");
}

export function formatConflictResolvePrompt(
    operation: GitConflictOperation | undefined,
    conflictedPaths: readonly string[],
): string {
    const opLabel = operation ?? "git";
    const fileList = conflictedPaths.length
        ? `\n\nConflicted files:\n${conflictedPaths.map((p) => `- \`${p}\``).join("\n")}`
        : "";
    return `Resolve the active ${opLabel} conflict in this workspace.${fileList}\n\nInspect the conflict markers carefully, preserve intended changes from both sides, stage the resolved files, and run relevant verification checks.`;
}

export function formatFailedCiFixPrompt(
    pr: Pick<LinkedPr, "number" | "title" | "url">,
    failedChecks: readonly PrCheckItem[],
    runId: string,
    logs: string,
    truncated: boolean,
): string {
    const prLabel = pr.number ? `PR #${pr.number}` : pr.url;
    const checkNames = failedChecks.map((c) => c.name).join(", ");
    const truncNote = truncated ? " (tail truncated to 12 KB)" : "";
    return [
        `CI failed on ${prLabel}${pr.title ? ` (${pr.title})` : ""}.`,
        checkNames ? `Failed checks: ${checkNames}` : undefined,
        `Workflow run ID: ${runId}${truncNote}`,
        "",
        "```",
        logs.trim(),
        "```",
        "",
        "Diagnose the root cause from the failed CI log above, implement a clean fix, and run the relevant checks locally to verify.",
    ]
        .filter((line) => line !== undefined)
        .join("\n");
}
