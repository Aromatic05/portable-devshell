import assert from "node:assert/strict";
import test from "node:test";

import {
    allocateWaterFillingBudgets,
    projectAgentModelToolResult,
} from "../../../src/execution/toolcall/projection/ResultRenderers.js";

test("allocateWaterFillingBudgets gives small files exact budgets and redistributes surplus to larger files", () => {
    // Total 1000 across 3 files of sizes [100, 150, 700]:
    // flat split would give 333 each and clip the 700-char file;
    // water-filling gives [100, 150, 700] with zero clipping.
    assert.deepEqual(
        allocateWaterFillingBudgets([100, 150, 700], 1000, 80),
        [100, 150, 700],
    );

    // Total 1000 across [100, 800, 800]: small gets 100, remaining 900 splits 450/450.
    assert.deepEqual(
        allocateWaterFillingBudgets([100, 800, 800], 1000, 80),
        [100, 450, 450],
    );

    // Zero-length (error/metadata) entries consume no content budget.
    assert.deepEqual(
        allocateWaterFillingBudgets([0, 900], 1000, 80),
        [0, 900],
    );
});

test("file_read projection uses water-filling so a large file alongside small files avoids needless clipping", () => {
    const small = "short content";
    const large = "L".repeat(2000);
    const rendered = projectAgentModelToolResult(
        "file_read",
        {
            files: [
                { content: small, path: "/repo/a.txt", view: "content" },
                { content: small, path: "/repo/b.txt", view: "content" },
                { content: small, path: "/repo/c.txt", view: "content" },
                { content: large, path: "/repo/d.txt", view: "content" },
            ],
        },
        { maxCharacters: 4000 },
    );
    assert.ok(rendered.includes(large), "expected large file not to be clipped");
    assert.doesNotMatch(rendered, /projectionClipped=true/u);
});
