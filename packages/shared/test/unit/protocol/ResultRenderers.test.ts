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

test("file_read projection head-clips numbered lines with an exact nextSelector instead of dropping the middle", () => {
    const lines = Array.from(
        { length: 80 },
        (_, i) => `${i + 1}: const line_${i + 1} = "${"x".repeat(40)}";`,
    ).join("\n");
    const rendered = projectAgentModelToolResult(
        "file_read",
        {
            files: [
                {
                    content: lines,
                    nextSelector: "81:raw",
                    path: "/repo/big.ts",
                    rawWindowSelector: "1-80:raw;next=81:raw",
                    truncated: true,
                    view: "content",
                },
            ],
        },
        { maxCharacters: 1200 },
    );
    assert.match(rendered, /1: const line_1 =/u);
    assert.doesNotMatch(rendered, /80: const line_80 =/u);
    assert.doesNotMatch(rendered, /semantic preview clipped/u);
    const match = /projectionClipped=true; nextSelector=(\d+)-80:raw;next=81:raw; continue with file_read on \/repo\/big\.ts/u.exec(
        rendered,
    );
    assert.ok(match, `expected exact nextSelector in:\n${rendered}`);
    const nextLine = Number.parseInt(match[1]!, 10);
    assert.ok(nextLine > 1 && nextLine < 80, `unexpected nextLine=${nextLine}`);
    assert.ok(rendered.includes(`${nextLine - 1}: const line_${nextLine - 1} =`));
    assert.ok(!rendered.includes(`${nextLine}: const line_${nextLine} =`));
});

test("file_glob projection surfaces unreachedPatterns when pagination stops before later patterns", () => {
    const rendered = projectAgentModelToolResult("file_glob", {
        entries: [{ path: "/repo/packages/a.ts", type: "file" }],
        nextCursor: "cursor-1",
        unreachedPatterns: ["/repo/docs/*"],
    });
    assert.match(
        rendered,
        /unreachedPatterns=\["\/repo\/docs\/\*"\] \(not scanned yet; continue with cursor or query separately\)/u,
    );
    assert.match(rendered, /nextCursor=cursor-1/u);

    const emptyPage = projectAgentModelToolResult("file_glob", {
        entries: [],
        nextCursor: "cursor-2",
        unreachedPatterns: ["/repo/docs/*"],
    });
    assert.match(
        emptyPage,
        /unreachedPatterns=\["\/repo\/docs\/\*"\] \(not scanned yet; continue with cursor or query separately\)/u,
    );
    assert.match(emptyPage, /nextCursor=cursor-2/u);
});

test("file_grep, bash_run, and code_eval projections use water-filling budgets to avoid needless clipping", () => {
    const bigMatches = "1: match\n".repeat(200);
    const grepRendered = projectAgentModelToolResult(
        "file_grep",
        {
            files: [
                { content: "1: hit", path: "/repo/a.ts" },
                { content: "1: hit", path: "/repo/b.ts" },
                { content: "1: hit", path: "/repo/c.ts" },
                { content: bigMatches, path: "/repo/d.ts" },
            ],
        },
        { maxCharacters: 4000 },
    );
    assert.ok(grepRendered.includes(bigMatches));
    assert.doesNotMatch(grepRendered, /projectionClipped=true/u);

    const longStdout = "O".repeat(2200);
    const bashRendered = projectAgentModelToolResult(
        "bash_run",
        { exitCode: 0, stderr: "Compiling...", stdout: longStdout },
        { maxCharacters: 4000 },
    );
    assert.ok(bashRendered.includes(longStdout));
    assert.doesNotMatch(bashRendered, /semantic preview clipped/u);

    const longLogs = Array.from({ length: 40 }, (_, i) => ({
        level: "log",
        text: `step ${i}: ${"x".repeat(40)}`,
    }));
    const evalRendered = projectAgentModelToolResult(
        "code_eval",
        { hasValue: true, logs: longLogs, mode: "eval", value: true },
        { maxCharacters: 4000 },
    );
    assert.doesNotMatch(evalRendered, /logsProjectionClipped=true/u);
    assert.match(evalRendered, /step 39:/u);
});

test("task_manage lightweight projection truncates long commands and drops exited tasks before running ones", () => {
    const longCommand = `cargo test --workspace ${"--filter long-arg ".repeat(30)}`;
    const rendered = projectAgentModelToolResult(
        "task_manage",
        {
            tasks: [
                {
                    command: longCommand,
                    createdAtMs: 20,
                    cwd: "/repo/wt-current",
                    humanControl: false,
                    id: "process-running-1",
                    kind: "task",
                    persistent: false,
                    pty: false,
                    state: "running",
                },
                ...Array.from({ length: 10 }, (_, index) => ({
                    command: `exited-${index} ${"x".repeat(400)}`,
                    createdAtMs: 10 - index,
                    cwd: `/repo/wt-old-${index}`,
                    exitCode: 0,
                    humanControl: false,
                    id: `process-exited-${index}`,
                    kind: "task",
                    persistent: false,
                    pty: false,
                    state: "exited",
                })),
            ],
        },
        { maxCharacters: 1500 },
    );
    assert.ok(rendered.length <= 1500, `expected <= 1500 chars, got ${rendered.length}`);
    const parsed = JSON.parse(rendered) as {
        omittedTasks?: number;
        tasks: Array<{ command?: string; id: string; state: string }>;
    };
    assert.equal(parsed.tasks[0]?.id, "process-running-1");
    assert.equal(parsed.tasks[0]?.state, "running");
    assert.ok((parsed.tasks[0]?.command?.length ?? 0) <= 128);
    assert.ok((parsed.omittedTasks ?? 0) > 0);
});

test("file_grep lightweight projection renders files and count outputMode compactly", () => {
    const filesRendered = projectAgentModelToolResult("file_grep", {
        files: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
        nextCursor: "cur-1",
        outputMode: "files",
    });
    assert.equal(
        filesRendered,
        "src/a.ts\nsrc/b.ts\nnextCursor=cur-1; continue with file_grep cursor only",
    );

    const countRendered = projectAgentModelToolResult("file_grep", {
        files: [
            { matchCount: 12, path: "src/a.ts" },
            { matchCount: 3, path: "src/b.ts" },
        ],
        outputMode: "count",
    });
    assert.equal(countRendered, "src/a.ts: 12\nsrc/b.ts: 3");
});
