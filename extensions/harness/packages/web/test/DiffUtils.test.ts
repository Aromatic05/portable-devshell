import { describe, expect, it } from "vitest";

import {
    buildHunkPatch,
    computeFilePatchHash,
    extractDiffExcerpt,
    formatConflictResolvePrompt,
    formatFailedCiFixPrompt,
    formatReviewCommentsPrompt,
    isSafeHttpUrl,
    loadViewedMap,
    saveViewedMap,
} from "../src/components/inspector/DiffUtils.js";
import { parseUnifiedPatch } from "../src/lib/format.js";

const SAMPLE_TWO_HUNK_PATCH = [
    "diff --git a/src/demo.ts b/src/demo.ts",
    "index 1111111..2222222 100644",
    "--- a/src/demo.ts",
    "+++ b/src/demo.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    " const c = 3;",
    "@@ -10,3 +10,4 @@",
    " function run() {",
    "-  return false;",
    "+  const ok = true;",
    "+  return ok;",
    " }",
    "",
].join("\n");

describe("DiffUtils (Track A Git / Review / PR helpers)", () => {
    it("extracts individual self-contained hunk patches cleanly", () => {
        const h0 = buildHunkPatch(SAMPLE_TWO_HUNK_PATCH, 0);
        const h1 = buildHunkPatch(SAMPLE_TWO_HUNK_PATCH, 1);
        expect(h0).toContain("diff --git a/src/demo.ts b/src/demo.ts");
        expect(h0).toContain("@@ -1,3 +1,3 @@");
        expect(h0).not.toContain("@@ -10,3 +10,4 @@");

        expect(h1).toContain("--- a/src/demo.ts");
        expect(h1).toContain("@@ -10,3 +10,4 @@");
        expect(h1).not.toContain("@@ -1,3 +1,3 @@");

        expect(buildHunkPatch(SAMPLE_TWO_HUNK_PATCH, 2)).toBeUndefined();
        expect(
            buildHunkPatch(`${SAMPLE_TWO_HUNK_PATCH}\n... [diff truncated]\n`, 0),
        ).toBeUndefined();
    });

    it("captures multi-line code excerpts and tracks hunkIndex in parseUnifiedPatch", () => {
        const parsed = parseUnifiedPatch(SAMPLE_TWO_HUNK_PATCH);
        const hunks = parsed.filter((l) => l.kind === "hunk");
        expect(hunks.map((h) => h.hunkIndex)).toEqual([0, 1]);

        const newExcerpt = extractDiffExcerpt(parsed, 11, 12, "new");
        expect(newExcerpt).toBe("  const ok = true;\n  return ok;");

        const oldExcerpt = extractDiffExcerpt(parsed, 2, 2, "old");
        expect(oldExcerpt).toBe("const b = 2;");
    });

    it("invalidates file patch hash whenever diff patch content changes", () => {
        const hash1 = computeFilePatchHash({
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: SAMPLE_TWO_HUNK_PATCH,
        });
        const hash2 = computeFilePatchHash({
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: SAMPLE_TWO_HUNK_PATCH.replace("20", "21"),
        });
        expect(hash1).not.toBe(hash2);
    });

    it("formats review comments, conflict prompts, and failed CI fix prompts cleanly", () => {
        const rev = formatReviewCommentsPrompt([
            {
                id: "c1",
                sessionId: "s1",
                filePath: "src/demo.ts",
                lineStart: 11,
                lineEnd: 12,
                side: "new",
                excerpt: "const ok = true;\nreturn ok;",
                body: "Simplify return",
                resolved: false,
                createdAt: "",
                updatedAt: "",
            },
        ]);
        expect(rev).toContain("src/demo.ts:11-12 (new) — Simplify return");
        expect(rev).toContain("const ok = true;");

        const conflict = formatConflictResolvePrompt("rebase", ["a.ts", "b.ts"]);
        expect(conflict).toContain("rebase conflict");
        expect(conflict).toContain("`a.ts`");

        const ci = formatFailedCiFixPrompt(
            { number: 42, title: "Add loop", url: "https://github.com/o/r/pull/42" },
            [{ name: "unit-tests", status: "fail", runId: "999" }],
            "999",
            "AssertionError: expected 1 to be 2",
            true,
        );
        expect(ci).toContain("PR #42");
        expect(ci).toContain("unit-tests");
        expect(ci).toContain("tail truncated to 12 KB");
        expect(ci).toContain("AssertionError: expected 1 to be 2");

        // Fence-safe wrapping when excerpt itself contains triple backticks
        const fenced = formatReviewCommentsPrompt([
            {
                id: "c2",
                sessionId: "s1",
                filePath: "README.md",
                lineStart: 1,
                excerpt: "```ts\nconst a = 1;\n```",
                body: "Check snippet",
                resolved: false,
                createdAt: "",
                updatedAt: "",
            },
        ]);
        expect(fenced).toContain("````");
    });

    it("bounds Viewed localStorage across files and sessions and validates http(s) URLs", () => {
        expect(isSafeHttpUrl("https://github.com/o/r/pull/1")).toBe(true);
        expect(isSafeHttpUrl("http://localhost:3000")).toBe(true);
        expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
        expect(isSafeHttpUrl("data:text/html,<h1>x</h1>")).toBe(false);

        const mem = new Map<string, string>();
        const orig = globalThis.localStorage;
        Object.defineProperty(globalThis, "localStorage", {
            configurable: true,
            value: {
                getItem: (k: string) => mem.get(k) ?? null,
                setItem: (k: string, v: string) => {
                    mem.set(k, v);
                },
            },
        });
        try {
            const big: Record<string, string> = {};
            for (let i = 0; i < 250; i += 1) big[`file_${i}.ts`] = `h${i}`;
            saveViewedMap("sess_big", big);
            const loaded = loadViewedMap("sess_big");
            expect(Object.keys(loaded).length).toBe(200);
            expect(loaded["file_249.ts"]).toBe("h249");
            expect(loaded["file_0.ts"]).toBeUndefined();

            for (let s = 0; s < 40; s += 1) {
                saveViewedMap(`sess_${s}`, { "a.ts": `v${s}` });
            }
            const raw = JSON.parse(mem.get("harness:diff-viewed:v1") ?? "{}") as Record<
                string,
                unknown
            >;
            expect(Object.keys(raw).length).toBe(30);
        } finally {
            Object.defineProperty(globalThis, "localStorage", { configurable: true, value: orig });
        }
    });
});
