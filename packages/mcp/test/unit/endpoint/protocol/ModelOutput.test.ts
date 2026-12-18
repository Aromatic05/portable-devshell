import assert from "node:assert/strict";
import test from "node:test";

import { McpNativeToolResult } from "../../../../src/protocol/call/Boundary.ts";
import {
    projectMcpModelOutput,
    resolveToolOutputBudget,
    validateMcpModelOutputBudget,
} from "../../../../src/protocol/call/ModelOutput.ts";
import type { JsonValue } from "@portable-devshell/shared";
import {
    applyConfigMcpPatch,
    normalizeConfigGlobalDraft,
    parseConfigMcpPatch,
    validateConfigSemantics,
} from "@portable-devshell/shared";

function data(value: JsonValue | McpNativeToolResult): Record<string, JsonValue> {
    return (value instanceof McpNativeToolResult ? value.structuredContent : value) as Record<
        string,
        JsonValue
    >;
}

function size(value: JsonValue | McpNativeToolResult): number {
    const structured = data(value);
    const content = value instanceof McpNativeToolResult ? value.content : [];
    return (
        Buffer.byteLength(JSON.stringify(structured), "utf8") +
        content.reduce(
            (total, entry) =>
                total + (entry.type === "text" ? Buffer.byteLength(entry.text, "utf8") : 0),
            0,
        )
    );
}

test("model projection keeps small native results and bypasses MCP App interactions", () => {
    const result = new McpNativeToolResult({
        content: [{ text: "ok", type: "text" }],
        isError: false,
        structuredContent: { ok: true },
        _meta: { "openai/outputTemplate": "ui://test/app" },
    });
    assert.equal(projectMcpModelOutput("file_read", result), result);
    assert.equal(projectMcpModelOutput("mcpapp_open", result), result);
});

test("bash and task_input compact complete results even below the budget without mutating the source", () => {
    const original = {
        termination: "exited",
        exitCode: 0,
        durationMs: 12,
        stdout: "hello\n",
        stderr: "",
        stdoutBytes: 6,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutArtifact: { handle: "hidden", blake3: "hash", sourceBytes: 6 },
        stdoutPath: "/.devshell/tool-results/hidden/stdout",
        waitMs: 10000,
        waitReason: "terminal",
        untilExit: true,
        task: { id: "task-1", status: "0", pty: false },
        cursor: "tc3_done",
    };
    const snapshot = structuredClone(original);
    for (const name of ["bash_run", "task_input"]) {
        assert.deepEqual(data(projectMcpModelOutput(name, original)), {
            exitCode: 0,
            durationMs: 12,
            stdout: "hello\n",
        });
    }
    assert.deepEqual(original, snapshot);
    assert.equal(projectMcpModelOutput("mcpapp_open", original), original);
});

test("process projection retains running task continuation, terminal exceptions and recovery", () => {
    const running = {
        termination: "running",
        task: {
            id: "task-1",
            status: "running",
            pty: true,
            humanControl: true,
            alternateScreen: true,
        },
        cursor: "tc3_resume",
        stdout: "",
        stderr: "",
        waitReason: "timeout",
        waitMs: 1000,
        detached: true,
        waitError: { code: "wait.registrationFailed", message: "Observe task." },
        comment: ["User instruction"],
    };
    assert.deepEqual(data(projectMcpModelOutput("bash_run", running)), {
        task: "task-1",
        cursor: "tc3_resume",
        humanControl: true,
        alternateScreen: true,
        detached: true,
        waitError: running.waitError,
        comment: running.comment,
    });
    assert.deepEqual(
        data(
            projectMcpModelOutput("task_input", {
                termination: "signaled",
                termSignal: 15,
                task: { id: "task-1", status: "failed", pty: false },
                cursor: "done",
                stdout: "",
                stderr: "killed",
            }),
        ),
        { termination: "signaled", termSignal: 15, stderr: "killed" },
    );
    assert.deepEqual(
        data(
            projectMcpModelOutput("bash_run", {
                termination: "timeout",
                timedOut: true,
                stdout: "",
                stderr: "",
            }),
        ),
        { termination: "timeout" },
    );
    assert.deepEqual(
        data(
            projectMcpModelOutput("bash_run", {
                termination: "exited",
                exitCode: 1,
                stdout: "",
                stderr: "failed",
                task: { id: "task-1", status: "1", pty: false },
                cursor: "done",
            }),
        ),
        { exitCode: 1, stderr: "failed" },
    );
    const error = {
        error: {
            code: "process.hostFailed",
            details: { taskId: "task-1", taskStart: "confirmed" },
        },
    };
    assert.equal(projectMcpModelOutput("bash_run", error), error);
});

test("model-only clipping retains recovery handles and incomplete artifact information", () => {
    const original = {
        termination: "exited",
        exitCode: 0,
        stdout: "x".repeat(14_000),
        stderr: "",
        stdoutBytes: 14_000,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutArtifact: { handle: "hidden", artifactTruncated: true, blake3: "hash" },
        stdoutPath: "/.devshell/tool-results/hidden/stdout",
        task: { id: "task-1", status: "0", pty: false },
        cursor: "tc3_done",
    };
    const output = data(projectMcpModelOutput("bash_run", original));
    assert.equal(output.stdoutTruncated, true);
    assert.equal(output.stdoutBytes, 14_000);
    assert.equal(output.stdoutPath, original.stdoutPath);
    assert.equal(output.stdoutArtifactTruncated, true);
    assert.equal(output.stdoutArtifact, undefined);
    assert.equal(output.task, "task-1");
    assert.equal(output.cursor, "tc3_done");
    assert.equal(output.termination, undefined);
    assert.equal(output.stderr, undefined);
    assert.equal(output.stderrTruncated, undefined);
});

test("bash model output stays bounded and retains recovery paths and execution status", () => {
    const original = {
        stdout: "BEGIN\n" + "中".repeat(7_000) + "\nEND",
        stderr: "WARNING\n" + "界".repeat(2_000),
        stdoutBytes: 21_010,
        stderrBytes: 6_008,
        stdoutPath: "/.devshell/tool-results/one/stdout",
        stderrPath: "/.devshell/tool-results/one/stderr",
        stdoutTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
    };
    const projected = projectMcpModelOutput("bash_run", original);
    const output = data(projected);
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(output.stdoutPath, original.stdoutPath);
    assert.equal(output.stderrPath, original.stderrPath);
    assert.equal(output.exitCode, 0);
    assert.equal(output.stdoutTruncated, true);
    assert.equal(output.stderrTruncated, true);
    assert.equal((output.stdout as string).startsWith("BEGIN"), true);
    assert.equal((output.stdout as string).endsWith("END"), true);
    assert.equal((output.stdout as string).includes("�"), false);
    assert.equal(original.stdout.includes("\nEND"), true);
});

test("default 4000-token bash budget preserves ~11 KB of complete source output", () => {
    for (const stdoutSize of [10_720, 10_992]) {
        const rows = 160;
        const perRow = Math.floor(stdoutSize / rows);
        const leftover = stdoutSize - rows * perRow;
        const stdout = Array.from({ length: rows }, (_, index) => {
            const prefix = "line_" + String(index).padStart(4, "0") + "_";
            const fill = perRow - prefix.length - 1 + (index === rows - 1 ? leftover : 0);
            return prefix + "x".repeat(fill) + "\n";
        }).join("");
        const result = {
            exitCode: 0,
            stdout,
            stderr: "",
            stdoutBytes: Buffer.byteLength(stdout),
            stderrBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false,
            termination: "exited",
            durationMs: 5,
        };
        const projected = projectMcpModelOutput("bash_run", result);
        assert.equal(size(projected) <= 4_000 * 3, true);
        assert.equal(data(projected).stdout === stdout, true);
        assert.equal(data(projected).stdoutTruncated, undefined);
    }
});

test("bash projection with smaller custom budget trims the same source output", () => {
    const original = {
        stdout: "source line\n".repeat(900),
        stderr: "",
        stdoutBytes: 10_800,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
    };
    const projected = projectMcpModelOutput("bash_run", original, {
        byTool: { bash_run: 1_000 },
    });
    assert.equal(size(projected) <= 1_000 * 3, true);
    assert.equal(data(projected).stdoutTruncated, true);
    assert.notEqual(data(projected).stdout, original.stdout);
});

test("native presentation text also consumes the 4000-token bash budget", () => {
    const stdout = Array.from(
        { length: 160 },
        (_, index) => "line_" + String(index).padStart(4, "0") + "_" + "x".repeat(56) + "\n",
    ).join("");
    const original = {
        stdout,
        stderr: "",
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
    };
    assert.equal(size(original) < 4_000 * 3, true);
    const native = new McpNativeToolResult({
        structuredContent: original,
        content: [{ text: "presentation ".repeat(200), type: "text" }],
    });
    const projected = projectMcpModelOutput("bash_run", native);
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(data(projected).stdoutTruncated, true);
    assert.notEqual(data(projected).stdout, stdout);
});

test("file_read preserves file identity and resumes its original paged selector", () => {
    const content = Array.from({ length: 200 }, (_, i) => `${i + 1}:${"x".repeat(140)}`).join("\n");
    const value = {
        files: [{ path: "/project/src/a.ts", view: "content", content, nextSelector: "201" }],
    };
    const projected = projectMcpModelOutput("file_read", value);
    const file = data(projected).files as Array<Record<string, JsonValue>>;
    assert.equal(size(projected) <= 6_000 * 3, true);
    assert.equal(file[0]?.path, "/project/src/a.ts");
    assert.equal(file[0]?.truncated, true);
    assert.match(file[0]?.nextSelector as string, /^\d+-200:raw;next=201$/u);
    assert.equal((file[0]?.content as string).startsWith("1:"), true);
    assert.match(String((data(projected).comment as string[] | undefined)?.[0]), /nextSelector/u);
});

test("MCP truncation preserves a delivered user Comment before appending recovery advice", () => {
    const original = {
        files: [
            {
                path: "/project/a.ts",
                content: Array.from({ length: 200 }, (_, i) => `${i + 1}:${"x".repeat(140)}`).join(
                    "\n",
                ),
                view: "content",
            },
        ],
        comment: ["User instruction: do not change another file"],
    };
    const result = data(projectMcpModelOutput("file_read", original));
    assert.equal((result.comment as string[])[0], original.comment[0]);
    assert.match((result.comment as string[])[1] ?? "", /nextSelector/u);
});

test("file_read outline previews never fabricate an invalid content selector", () => {
    const original = {
        files: [
            {
                path: "src/engine.ts",
                view: "outline",
                parseStatus: "complete",
                content: "export function example()\n".repeat(2_000),
            },
        ],
    };
    const projected = projectMcpModelOutput("file_read", original);
    const file = (data(projected).files as Array<Record<string, JsonValue>>)[0]!;
    assert.equal(size(projected) <= 6_000 * 3, true);
    assert.equal(file.view, "outline");
    assert.equal(file.truncated, true);
    assert.equal(file.nextSelector, undefined);
    assert.match(file.content as string, /^export function/u);
});

test("file_grep keeps exact-file continuation and individual hit identities", () => {
    const content = Array.from({ length: 180 }, (_, i) => `*${i + 1}:${"a".repeat(95)}`).join("\n");
    const projected = projectMcpModelOutput("file_grep", {
        files: [{ path: "src/engine.ts", content, nextLine: 181 }],
        nextCursor: "cursor-123",
    });
    const output = data(projected);
    const file = (output.files as Array<Record<string, JsonValue>>)[0]!;
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(file.path, "src/engine.ts");
    assert.equal(file.truncated, true);
    assert.equal(typeof file.nextLine, "number");
    assert.equal((file.nextLine as number) <= 180, true);
    assert.equal(output.nextCursor, "cursor-123");
    assert.match(String((output.comment as string[] | undefined)?.[0]), /startLine/u);
});

test("file_edit explicitly accounts for omitted applied operations", () => {
    const operations = Array.from({ length: 100 }, (_, i) => ({
        action: "patch",
        path: `src/example-${i}.ts`,
        status: "applied",
        addedLines: 1,
        removedLines: 0,
        diff: "x".repeat(1_000),
    }));
    const projected = projectMcpModelOutput("file_edit", { operations });
    const output = data(projected);
    assert.equal(size(projected) <= 2_000 * 3, true);
    assert.equal((output.omittedOperations as number) > 0, true);
    const shown = output.operations as Array<Record<string, JsonValue>>;
    assert.equal(shown.length + (output.omittedOperations as number), 100);
    assert.equal(
        shown.every((operation) => operation.status === "applied"),
        true,
    );
    assert.equal(
        shown.every((operation) => operation.diff === undefined),
        true,
    );
});

test("cursor-consuming results are never silently replaced with a preview", () => {
    const glob = {
        entries: Array.from({ length: 200 }, (_, i) => ({
            path: `path/${i}`,
            type: "file",
        })),
        nextCursor: "after-200",
    };
    assert.equal(projectMcpModelOutput("file_glob", glob), glob);
});

test("task_input large output is projected by projectBash and gets recovery hint", () => {
    const original = {
        task: { id: "task-1", status: "0", pty: false },
        stdout: "BEGIN\n" + "中".repeat(7_000) + "\nEND",
        stderr: "WARNING\n" + "界".repeat(2_000),
        stdoutBytes: 21_010,
        stderrBytes: 6_008,
        stdoutPath: "/.devshell/tool-results/task-1/stdout",
        stderrPath: "/.devshell/tool-results/task-1/stderr",
        stdoutTruncated: false,
        stderrTruncated: false,
        cursor: "cursor-2",
        waitReason: "terminal",
        waitMs: 1_000,
        termination: "exited",
        exitCode: 0,
    };
    const projected = projectMcpModelOutput("task_input", original);
    const output = data(projected);
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(output.stdoutPath, original.stdoutPath);
    assert.equal(output.stderrPath, original.stderrPath);
    assert.equal(output.stdoutTruncated, true);
    assert.equal(output.stderrTruncated, true);
    assert.equal((output.stdout as string).startsWith("BEGIN"), true);
    assert.equal((output.stdout as string).endsWith("END"), true);
    assert.equal((output.stdout as string).includes("\uFFFD"), false);
    assert.match(
        String((output.comment as string[] | undefined)?.[0]),
        /stdoutPath or stderrPath/u,
    );
});

test("model budgets allow caller-selected sizes without tool-specific minimums", () => {
    assert.doesNotThrow(() =>
        validateMcpModelOutputBudget({
            maxTokens: 3_000,
            byTool: { task_input: 256, file_glob: 512 },
        }),
    );
    assert.doesNotThrow(() =>
        validateMcpModelOutputBudget({
            maxTokens: 40_000,
            byTool: { file_read: 30_000 },
        }),
    );
    assert.throws(() => validateMcpModelOutputBudget({ maxTokens: 0 }));
    assert.throws(() => validateMcpModelOutputBudget({ byTool: { bash_run: -1 } }));
    assert.throws(() => validateMcpModelOutputBudget({ defaultTokens: 1.5 }));
});

test("explicit defaultTokens overrides per-tool library output presets", () => {
    const original = { stdout: "line".repeat(2_000), stderr: "", exitCode: 0 };
    const projected = projectMcpModelOutput("bash_run", original, { defaultTokens: 128 });
    assert.ok(size(projected) <= 128 * 3);
    assert.notDeepEqual(projected, original);
});

test("oversized read metadata does not turn a successful ToolCall into an error", () => {
    const original = {
        files: Array.from({ length: 40 }, (_, i) => ({
            path: `large-file-${i}`,
            content: "x".repeat(1_000),
            view: "content",
        })),
    };
    assert.equal(projectMcpModelOutput("file_read", original, { maxTokens: 1 }), original);
});

test("Control MCP modelOutput survives draft normalization and update patches", () => {
    const base = normalizeConfigGlobalDraft({});
    const parsed = parseConfigMcpPatch({
        modelOutput: {
            defaultTokens: 8_000,
            maxTokens: 12_000,
            byTool: { bash_run: 6_000, file_read: 10_000 },
        },
    });
    const next = normalizeConfigGlobalDraft({
        mcp: applyConfigMcpPatch(base.mcp, parsed),
    });
    assert.equal(next.mcp.modelOutput?.byTool?.bash_run, 6_000);
    assert.equal(next.mcp.modelOutput?.defaultTokens, 8_000);
    assert.doesNotThrow(() => validateConfigSemantics({ ...next, instances: [] }));
    assert.doesNotThrow(() =>
        validateConfigSemantics({
            ...next,
            instances: [],
            mcp: { ...next.mcp, modelOutput: { byTool: { task_input: 2_000 } } },
        }),
    );
    const cleared = normalizeConfigGlobalDraft({
        mcp: applyConfigMcpPatch(next.mcp, parseConfigMcpPatch({ modelOutput: null })),
    });
    assert.equal(cleared.mcp.modelOutput, undefined);
});

test("第 41 项编辑失败的全局摘要在默认模型预算裁剪后仍然可见", () => {
    const operations = Array.from({ length: 41 }, (_, i) => ({
        action: "write",
        path: "nested/" + "p".repeat(150) + `/file-${i}.txt`,
        status: i === 40 ? "failed" : "applied",
        ...(i === 40
            ? { error: { code: "file.ioError", message: "Permission denied" } }
            : { addedLines: 1 }),
    }));
    const raw = { operations, revision: "original-revision" };
    const original = new McpNativeToolResult({
        content: [],
        isError: false,
        structuredContent: raw,
    });
    const projected = projectMcpModelOutput("file_edit", original);
    const output = data(projected);
    const summary = output.editSummary as Record<string, JsonValue>;
    assert.equal(summary?.totalOperations, 41);
    assert.equal(summary?.failedOperations, 1);
    assert.equal(summary?.partial, true);
    assert.match(JSON.stringify(summary?.failures), /file-40.txt.*Permission denied/u);
    assert.equal(
        (output.operations as JsonValue[]).length + (output.omittedOperations as number),
        41,
    );
    assert.equal(size(projected) <= 6_000, true);
    assert.equal(raw.operations.length, 41);
    assert.equal(raw.operations[40]?.status, "failed");
    assert.equal(output.revision, raw.revision);
    assert.equal((projected as McpNativeToolResult).isError, false);
});

test("模型编辑全失败摘要显式计算被省略的失败，纯成功不变成错误", () => {
    for (const status of ["failed", "applied"]) {
        const operations = Array.from({ length: 41 }, (_, i) => ({
            path: `src/${i}.ts`,
            status,
            diff: "中".repeat(1_000),
            ...(status === "failed" ? { error: { message: "conflict" } } : {}),
        }));
        const original = new McpNativeToolResult({
            content: [],
            structuredContent: { operations },
            isError: false,
        });
        const projected = projectMcpModelOutput("file_edit", original);
        const summary = data(projected).editSummary as Record<string, JsonValue>;
        assert.equal(summary.failedOperations, status === "failed" ? 41 : 0);
        assert.equal(summary.partial, false);
        assert.equal(summary.omittedFailures, status === "failed" ? 36 : 0);
        assert.equal((projected as McpNativeToolResult).isError, false);
        assert.ok(size(projected) <= 6_000);
        assert.equal(operations[0]?.diff, "中".repeat(1_000));
    }
});

test("file_read returns an indivisible 20 KB line instead of an empty self-continuation", () => {
    for (const line of [1, 73]) {
        const original = {
            files: [
                {
                    path: "fixture.json",
                    view: "content",
                    content: `${line}:${"x".repeat(20_000)}`,
                    truncated: false,
                },
            ],
        };
        const projected = projectMcpModelOutput("file_read", original);
        const file = (data(projected).files as Array<Record<string, JsonValue>>)[0]!;
        assert.equal(file.content, original.files[0]!.content);
        assert.equal(file.nextSelector, undefined);
        assert.equal(
            projectMcpModelOutput("file_read", original, {
                byTool: { file_read: 10_000 },
            }),
            original,
        );
    }
});

test("file_read keeps worker continuation when the next indivisible line exceeds the budget", () => {
    const original = {
        files: [
            {
                path: "fixture.json",
                view: "content",
                content: `73:${"界".repeat(8_000)}`,
                truncated: true,
                nextSelector: "74",
            },
        ],
    };
    const projected = projectMcpModelOutput("file_read", original);
    const file = (data(projected).files as Array<Record<string, JsonValue>>)[0]!;
    assert.equal(file.content, original.files[0]!.content);
    assert.equal(file.nextSelector, "74");
});

test("task_inspect oversized screen text is bounded and marked truncated", () => {
    const original = {
        task: "process-1",
        state: "running",
        humanControl: false,
        seq: 10,
        rows: 500,
        cols: 200,
        cursorRow: 0,
        cursorCol: 0,
        alternateScreen: false,
        text: "HEADER\n" + "屏".repeat(6_000) + "\nFOOTER",
    };
    const projected = projectMcpModelOutput("task_inspect", original);
    const output = data(projected);
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(output.truncated, true);
    assert.equal((output.text as string).startsWith("HEADER"), true);
    assert.equal((output.text as string).endsWith("FOOTER"), true);
    assert.equal((output.text as string).includes("\uFFFD"), false);
});

test("task_manage oversized list keeps running/persistent tasks and accounts for omitted tasks", () => {
    const running = Array.from({ length: 4 }, (_, i) => ({
        id: `process-running-${i}`,
        kind: "terminal",
        persistent: true,
        pty: true,
        state: "running",
        command: "bash",
        humanControl: false,
        createdAtMs: 1_000 + i,
    }));
    const completed = Array.from({ length: 30 }, (_, i) => ({
        id: `process-done-${i}`,
        kind: "task",
        persistent: false,
        pty: false,
        state: "exited",
        command: "echo " + "x".repeat(240),
        cwd: "/workspace/very/long/path/that/fills/budget",
        humanControl: false,
        exitCode: 0,
        createdAtMs: 500 + i,
    }));
    const original = { tasks: [...running, ...completed] };
    const projected = projectMcpModelOutput("task_manage", original);
    const output = data(projected);
    const kept = output.tasks as Array<Record<string, JsonValue>>;
    assert.equal(size(projected) <= 1_000 * 3, true);
    assert.equal((output.omittedTasks as number) > 0, true);
    assert.equal(kept.length + (output.omittedTasks as number), 34);
    for (const r of running) {
        assert.equal(
            kept.some((entry) => entry.id === r.id),
            true,
        );
    }
});

test("resolveToolOutputBudget resolves per-tool defaults and policy overrides consistently", () => {
    assert.deepEqual(resolveToolOutputBudget("code_eval"), {
        tokens: 4_000,
        maxBytes: 12_000,
    });
    assert.deepEqual(resolveToolOutputBudget("file_glob"), {
        tokens: 2_000,
        maxBytes: 6_000,
    });
    assert.deepEqual(resolveToolOutputBudget("task_manage"), {
        tokens: 1_000,
        maxBytes: 3_000,
    });
    assert.deepEqual(
        resolveToolOutputBudget("code_eval", {
            byTool: { code_eval: 2_500 },
            maxTokens: 2_000,
        }),
        { tokens: 2_000, maxBytes: 6_000 },
    );
});

test("non-cursor file_glob results are bounded with explicit omittedEntries and recovery hint", () => {
    const original = {
        entries: Array.from({ length: 300 }, (_, i) => ({
            path: `packages/feature/src/module-${i}.ts`,
            type: "file",
        })),
    };
    const projected = projectMcpModelOutput("file_glob", original);
    const output = data(projected);
    const kept = output.entries as Array<Record<string, JsonValue>>;
    assert.equal(size(projected) <= 2_000 * 3, true);
    assert.equal(output.truncated, true);
    assert.equal((output.omittedEntries as number) > 0, true);
    assert.equal(kept.length + (output.omittedEntries as number), 300);
    assert.match(String((output.comment as string[] | undefined)?.[0]), /narrower patterns/u);
});

test("code_eval eval and describe outputs are bounded within the 4000-token default budget", () => {
    const largeEval = {
        mode: "eval",
        hasValue: true,
        logs: Array.from({ length: 60 }, (_, i) => ({
            level: "log",
            text: `step-${i}: ${"L".repeat(200)}`,
            timestampMs: i,
        })),
        meta: {
            callId: "code_large",
            durationMs: 50,
            toolCalls: 4,
            truncatedLogs: false,
            truncatedValue: false,
        },
        value: "V".repeat(20_000),
    };
    const projectedEval = projectMcpModelOutput("code_eval", largeEval);
    const evalOutput = data(projectedEval);
    const evalMeta = evalOutput.meta as Record<string, JsonValue>;
    assert.equal(size(projectedEval) <= 4_000 * 3, true);
    assert.equal(evalMeta.truncatedValue, true);
    assert.match(String((evalOutput.comment as string[] | undefined)?.[0]), /filter or summarize/u);

    const largeDescribe = {
        mode: "describe",
        namespaces: ["file", "bash", "task"],
        dts:
            "declare namespace devshell {\n" + "  export const item: string;\n".repeat(1_000) + "}",
    };
    const projectedDescribe = projectMcpModelOutput("code_eval", largeDescribe);
    const describeOutput = data(projectedDescribe);
    assert.equal(size(projectedDescribe) <= 4_000 * 3, true);
    assert.equal(describeOutput.truncated, true);
    assert.match(
        String((describeOutput.comment as string[] | undefined)?.[0]),
        /narrower describe target/u,
    );
});

test("numbered file_read resumes only the exact remaining disjoint ranges", () => {
    const lines = [
        ...Array.from({ length: 400 }, (_, i) => i + 1),
        ...Array.from({ length: 11 }, (_, i) => i + 650),
    ];
    const original = {
        files: [
            {
                path: "/repo/source.ts",
                view: "content",
                content: lines.map((n) => `${n}:${"x".repeat(100)}`).join("\n"),
                rawWindowSelector: "1-400,650-660:raw",
            },
        ],
    };
    const projected = projectMcpModelOutput("file_read", original);
    const file = (data(projected).files as Array<Record<string, JsonValue>>)[0]!;
    const delivered = (file.content as string).split("\n").map((line) => Number.parseInt(line, 10));
    assert.ok(delivered.length > 0 && delivered.length < 400);
    assert.deepEqual(delivered, lines.slice(0, delivered.length));
    assert.equal(file.nextSelector, `${delivered.length + 1}-400,650-660:raw`);
});

test("file_read raw clipping keeps disjoint ranges and the following open window", () => {
    const line = "x".repeat(100);
    const original = {
        files: [
            {
                path: "/repo/raw.txt",
                view: "raw",
                content: [line, line, ...Array.from({ length: 200 }, () => line)].join("\n"),
                rawWindowSelector: "1-2,300-499:raw;next=500:raw",
                nextSelector: "500:raw",
            },
        ],
    };
    const projected = projectMcpModelOutput("file_read", original, { defaultTokens: 250 });
    const files = data(projected).files as Array<Record<string, JsonValue>>;
    assert.ok(size(projected) <= 750);
    assert.equal(files[0]?.truncated, true);
    assert.equal(files[0]?.content, [line, line, line].join("\n"));
    assert.equal(files[0]?.nextSelector, "301-499:raw;next=500:raw");
});

test("file_read and file_grep use water-filling budgets so small files do not starve large ones", () => {
    const smallReads = Array.from({ length: 15 }, (_, index) => ({
        path: `/repo/small-${index}.ts`,
        view: "content",
        content: `1:export const s${index} = ${index};\n`,
        truncated: false,
    }));
    const largeRead = {
        path: "/repo/large.ts",
        view: "content",
        content: Array.from({ length: 600 }, (_, i) => `${i + 1}:${"a".repeat(60)}`).join("\n"),
        truncated: false,
    };
    const readProjected = projectMcpModelOutput("file_read", { files: [...smallReads, largeRead] });
    const readFiles = data(readProjected).files as Array<Record<string, JsonValue>>;
    assert.equal(size(readProjected) <= 6_000 * 3, true);
    // Flat division would cap large.ts at ~1.1 KB; water-filling gives it >12 KB.
    assert.equal(Buffer.byteLength(String(readFiles[15]?.content ?? ""), "utf8") > 12_000, true);

    const smallGreps = Array.from({ length: 15 }, (_, index) => ({
        path: `/repo/g-${index}.ts`,
        content: `*1:hit_${index}`,
        truncated: false,
    }));
    const largeGrep = {
        path: "/repo/big.ts",
        content: Array.from({ length: 400 }, (_, i) => `*${i + 1}:${"b".repeat(50)}`).join("\n"),
        truncated: false,
    };
    const grepProjected = projectMcpModelOutput("file_grep", { files: [...smallGreps, largeGrep] });
    const grepFiles = data(grepProjected).files as Array<Record<string, JsonValue>>;
    assert.equal(size(grepProjected) <= 4_000 * 3, true);
    // Flat division would cap big.ts at ~700 bytes; water-filling gives it >8 KB.
    assert.equal(Buffer.byteLength(String(grepFiles[15]?.content ?? ""), "utf8") > 8_000, true);
});

test("code_eval lets logs absorb unused value budget when return value is tiny", () => {
    const original = {
        mode: "eval",
        hasValue: true,
        logs: Array.from({ length: 30 }, (_, i) => ({
            level: "log",
            text: `log-${i}: ${"X".repeat(250)}`,
            timestampMs: i,
        })),
        meta: {
            callId: "code_tiny_value",
            durationMs: 10,
            toolCalls: 1,
            truncatedLogs: false,
            truncatedValue: false,
        },
        value: { ok: true },
    };
    const projected = projectMcpModelOutput("code_eval", original);
    const output = data(projected);
    const meta = output.meta as Record<string, JsonValue>;
    const keptLogs = output.logs as Array<Record<string, JsonValue>>;
    assert.equal(size(projected) <= 4_000 * 3, true);
    assert.equal(meta.truncatedLogs, false);
    assert.equal(meta.truncatedValue, false);
    assert.equal(keptLogs.length, 30);
    assert.deepEqual(output.value, { ok: true });
});

test("file_grep summary modes shed tail files cleanly without fabricating content fields", () => {
    const original = {
        files: Array.from({ length: 80 }, (_, index) => ({
            matchCount: index + 1,
            path: `/workspace/packages/module-${index}/src/very-long-component-name-${index}.ts`,
        })),
        outputMode: "count",
    };
    const projected = projectMcpModelOutput("file_grep", original, { defaultTokens: 300 });
    const output = data(projected);
    const files = output.files as Array<Record<string, JsonValue>>;
    assert.ok(size(projected) <= 900);
    assert.equal(output.outputMode, "count");
    assert.equal(output.truncated, true);
    assert.ok(typeof output.omittedFiles === "number" && output.omittedFiles > 0);
    assert.ok(files.length > 0 && files.length < 80);
    assert.equal(files[0]?.content, undefined);
    assert.equal(files[0]?.nextLine, undefined);
    assert.equal(files[0]?.matchCount, 1);
});

test("code_eval keeps an explicit null result when only logs are truncated", () => {
    const original = {
        mode: "eval",
        hasValue: true,
        value: null,
        logs: [{ level: "log", text: "x".repeat(20_000), timestampMs: 1 }],
        meta: { truncatedLogs: false, truncatedValue: false },
    };
    for (const mirror of [false, true]) {
        const output = data(projectMcpModelOutput("code_eval", original, {}, mirror));
        assert.equal(output.hasValue, true);
        assert.equal(output.value, null);
        assert.deepEqual(output.meta, { truncatedLogs: true, truncatedValue: false });
    }
});

test("escaped log bytes cannot consume the budget reserved for a small Code Mode result", () => {
    for (const mirror of [false, true]) {
        for (const value of [null, 42, { success: true }]) {
            const original = {
                mode: "eval",
                hasValue: true,
                value,
                logs: [{ level: "log", text: '\n"\\'.repeat(10_000), timestampMs: 1 }],
                meta: { truncatedLogs: false, truncatedValue: false },
            };
            const result = projectMcpModelOutput("code_eval", original, {}, mirror);
            assert.ok(size(result) <= (mirror ? 6_000 : 12_000));
            const output = data(result);
            assert.deepEqual(output.value, value);
            assert.deepEqual(output.meta, { truncatedLogs: true, truncatedValue: false });
            assert.equal((output.logs as JsonValue[]).length, 1);
        }
    }
});
