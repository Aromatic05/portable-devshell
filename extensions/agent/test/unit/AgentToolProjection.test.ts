import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@portable-devshell/shared";
import type { AgentToolDefinition } from "../../src/builtin/provider/AgentToolSession.ts";
import {
    AgentTaskHandleRegistry,
    hasExplicitAgentTaskCursor,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
    projectAgentModelTools,
} from "../../src/builtin/provider/AgentToolProjection.ts";

test("Agent model tools project compact descriptions while retaining essential grammar and unknown fields", () => {
    const tools = projectAgentModelTools([
        {
            name: "file_edit",
            description: "Worker's verbose edit instructions",
            inputSchema: {
                $defs: {
                    FileChangeResultDetail: {
                        enum: ["summary", "diff"],
                        type: "string",
                    },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    changes: {
                        description: "Worker's verbose changes doc",
                        minLength: 1,
                        type: "string",
                    },
                    extraFutureOption: {
                        description: "Future worker field preserved automatically",
                        type: "boolean",
                    },
                    resultDetail: {
                        $ref: "#/$defs/FileChangeResultDetail",
                    },
                },
                required: ["changes"],
                title: "FileChangeSetInput",
                type: "object",
            },
        },
    ]);
    assert.match(tools[0]!.description, /ordered multi-file change set/u);
    assert.match(tools[0]!.description, /Rewrite\/Delete require prior read/u);
    const input = tools[0]!.inputSchema as {
        $defs?: unknown;
        $schema?: unknown;
        additionalProperties?: unknown;
        properties?: Record<string, { description?: string; minLength?: number }>;
        title?: unknown;
    };
    assert.equal(input.$schema, undefined);
    assert.equal(input.title, undefined);
    assert.equal(input.$defs, undefined);
    assert.equal(input.additionalProperties, undefined);
    assert.equal(input.properties?.resultDetail, undefined);
    assert.equal(input.properties?.changes?.minLength, undefined);
    assert.match(input.properties?.changes?.description ?? "", /\*\*\* Begin Patch/u);
    assert.equal(
        input.properties?.extraFutureOption?.description,
        "Future worker field preserved automatically",
    );
});

test("Agent model tool results retain Comment advice and user instructions", () => {
    const comment = [
        "[file.partialRead] Continue with nextSelector.",
        "User requested a change of direction",
    ];
    const results: Array<[string, Record<string, JsonValue>]> = [
        [
            "file_read",
            {
                files: [
                    { path: "example.ts", view: "content", content: "1:hello", nextSelector: "2" },
                ],
            },
        ],
        ["bash_run", { stdout: "ok", stderr: "", exitCode: 0 }],
        ["file_edit", { operations: [{ action: "patch", path: "example.ts", status: "applied" }] }],
        [
            "task_input",
            {
                task: { id: "task-1", status: "0" },
                stdout: "done",
                stderr: "",
                termination: "exited",
                exitCode: 0,
            },
        ],
    ];
    for (const [toolName, value] of results) {
        const text = projectAgentModelToolResult(toolName, { ...value, comment });
        assert.ok(text.startsWith(`comment:\n${comment.join("\n")}\n`), toolName);
        assert.equal(text.split(comment[1]).length - 1, 1, toolName);
        assert.ok(text.length <= 12_000, toolName);
    }
});

test("Agent tool result truncation reserves Comment ahead of long output", () => {
    const instruction = "User asked to stop the current approach";
    const text = projectAgentModelToolResult("bash_run", {
        comment: [instruction],
        exitCode: 0,
        stdout: "x".repeat(50_000),
        stderr: "",
    });
    assert.ok(text.startsWith(`comment:\n${instruction}\n`));
    assert.ok(text.length <= 12_000);
});

test("Agent success renderers do not swallow a structured tool error", () => {
    for (const toolName of ["bash_run", "task_input", "task_inspect", "task_manage", "file_edit"]) {
        const text = projectAgentModelToolResult(toolName, {
            error: { code: "file.unreadRange", message: "read coverage required", retryable: true },
            comment: ["[file.unreadRange] Read the missing source lines."],
        });
        assert.match(text, /file\.unreadRange/u, toolName);
        assert.match(text, /read coverage required/u, toolName);
        assert.match(text, /Read the missing source lines/u, toolName);
        assert.ok(text.startsWith("comment:\n"), toolName);
    }
});

test("256-operation Agent edit projection preserves the middle failure and batch outcomes", () => {
    const operations = Array.from({ length: 256 }, (_, index) => ({
        action: "write",
        path: `src/feature-${index}-${"x".repeat(60)}.ts`,
        status: index < 127 ? "applied" : index === 127 ? "failed" : "notExecuted",
        ...(index === 127
            ? {
                  error: {
                      code: "file.writeFailed",
                      message: "D-FAILURE-MUST-SURVIVE: Permission denied",
                  },
              }
            : {}),
    }));
    const text = projectAgentModelToolResult("file_edit", { operations });
    assert.ok(text.length <= 12_000);
    assert.ok(text.includes(operations[127]!.path));
    assert.match(text, /file.writeFailed: D-FAILURE-MUST-SURVIVE: Permission denied/u);
    assert.match(
        text,
        /totalOperations=256 appliedOperations=127 failedOperations=1 notExecutedOperations=128/u,
    );
    assert.equal(operations[127]!.status, "failed");
});

test("Agent edit summary keeps all-success batches successful", () => {
    const text = projectAgentModelToolResult("file_edit", {
        operations: [{ action: "write", path: "a.ts", status: "applied", addedLines: 1 }],
    });
    assert.match(text, /appliedOperations=1 failedOperations=0 notExecutedOperations=0/u);
    assert.match(text, /write a.ts applied \+1/u);
    assert.doesNotMatch(text, /error=/u);
});

test("Agent model tool projection applies compact hints to core tools and _meta.devshell.mcp.inputHints to non-overridden properties", () => {
    const tools = projectAgentModelTools(
        [
            {
                name: "task_input",
                description: "Send input or read task output",
                _meta: {
                    devshell: {
                        mcp: {
                            inputHints: {
                                ctxId: "Current Context ID.",
                                customField: "Hint from _meta for future property.",
                            },
                        },
                    },
                },
                inputSchema: {
                    type: "object",
                    properties: {
                        ctxId: { type: "string", description: "Consumer only" },
                        task: { type: "string", description: "Original task description" },
                        input: { type: "string", description: "Stale input doc" },
                        cursor: { type: "string" },
                        customField: { type: "string", description: "Stale custom doc" },
                    },
                    required: ["ctxId", "task"],
                },
            },
            {
                name: "environ_remote",
                description: "Manage remote instances",
                _meta: {
                    devshell: {
                        mcp: {
                            inputHints: {
                                handle: "Remote handle name.",
                            },
                        },
                    },
                },
                inputSchema: {
                    type: "object",
                    properties: {
                        command: { type: "string" },
                        handle: { type: "string", description: "Verbose handle doc" },
                    },
                    required: ["command"],
                },
            },
        ],
        { remoteManagement: true },
    );

    assert.deepEqual(
        tools.map((tool) => tool.name),
        ["task_input"],
    );
    const taskInputSchema = tools[0]?.inputSchema as {
        properties?: Record<string, { description?: string }>;
        required?: string[];
    };
    assert.equal(taskInputSchema.properties?.ctxId, undefined);
    assert.deepEqual(taskInputSchema.required, ["task"]);
    assert.equal(taskInputSchema.properties?.task?.description, "Task or terminal ID.");
    assert.match(taskInputSchema.properties?.input?.description ?? "", /tmux send-keys/u);
    assert.match(taskInputSchema.properties?.cursor?.description ?? "", /cursor/u);
    assert.equal(
        taskInputSchema.properties?.customField?.description,
        "Hint from _meta for future property.",
    );
    assert.match(taskInputSchema.properties?.instance?.description ?? "", /Remote instance/u);
});

test("Agent Code Mode and remote env flags default to enabled and honor opt-out values", () => {
    assert.equal(isAgentCodeModeEnabled({}), true);
    assert.equal(isAgentCodeModeEnabled({ DEVSHELL_AGENT_CODE_MODE: "1" }), true);
    assert.equal(isAgentCodeModeEnabled({ DEVSHELL_AGENT_CODE_MODE: "0" }), false);
    assert.equal(isAgentCodeModeEnabled({ DEVSHELL_AGENT_CODE_MODE: "false" }), false);
    assert.equal(isAgentCodeModeEnabled({ DEVSHELL_AGENT_CODE_MODE: "off" }), false);

    assert.equal(isAgentRemoteEnabled({}), true);
    assert.equal(isAgentRemoteEnabled({ DEVSHELL_AGENT_REMOTE: "true" }), true);
    assert.equal(isAgentRemoteEnabled({ DEVSHELL_AGENT_REMOTE: "0" }), false);
    assert.equal(isAgentRemoteEnabled({ DEVSHELL_AGENT_REMOTE: "no" }), false);
});

test("Agent complete process result omits internal metadata and empty streams", () => {
    const result = {
        termination: "exited",
        exitCode: 0,
        durationMs: 12,
        stdout: "hello\n",
        stderr: "",
        stdoutBytes: 6,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        task: { id: "task-1", status: "0", pty: false },
        cursor: "tc3_done",
        stdoutPath: "/.devshell/tool-results/hidden/stdout",
        stdoutArtifact: { handle: "hidden" },
        waitReason: "terminal",
        waitMs: 10000,
    };
    const snapshot = structuredClone(result);
    for (const name of ["bash_run", "task_input"]) {
        assert.equal(
            projectAgentModelToolResult(name, result),
            "exitCode=0 durationMs=12\nstdout:\nhello\n",
        );
    }
    assert.deepEqual(result, snapshot);
});

test("Agent bash/task projection preserves handoff without echoing wait parameters", () => {
    const detachedResult = projectAgentModelToolResult("bash_run", {
        termination: "running",
        detached: true,
        waitMs: 120_000,
        untilExit: true,
        waitReason: "timeout",
        cursor: "cur-1",
        task: { id: "task-1", status: "running" },
        stdout: "building...",
        stderr: "",
    });
    assert.match(detachedResult, /^detached=true$/mu);
    assert.match(detachedResult, /^task=task-1$/mu);
    assert.match(detachedResult, /^cursor="cur-1"$/mu);
    assert.doesNotMatch(detachedResult, /termination=|waitReason=|waitMs=|untilExit=/u);

    const normalResult = projectAgentModelToolResult("task_input", {
        termination: "exited",
        exitCode: 0,
        detached: false,
        untilExit: false,
        durationMs: 42,
        stdout: "done",
        stderr: "",
    });
    assert.match(normalResult, /^exitCode=0 durationMs=42$/mu);
    assert.doesNotMatch(normalResult, /detached=/u);
    assert.doesNotMatch(normalResult, /untilExit=/u);
});

test("Agent clipped task_input output without an artifact directs read-only polling, not input replay", () => {
    const comment = `The task is still running.\n${"Review note. ".repeat(300)}`;
    const result = {
        termination: "running",
        task: { id: "process-1", status: "running", pty: true },
        cursor: "tc2_cHJvY2Vzcy0xOjE6MTAwMDA6MA",
        waitReason: "output",
        stdout: "x".repeat(10_000),
        stdoutBytes: 10_000,
        stdoutTruncated: false,
        stderr: "",
        stderrBytes: 0,
        stderrTruncated: false,
        artifactWarnings: ["stdout artifact could not be persisted: disk full"],
        comment: [comment],
    };

    for (const name of ["task_input", "devshell_task_input"]) {
        const text = projectAgentModelToolResult(name, result);
        assert.doesNotMatch(text, /rerun with narrower output/u, name);
        assert.ok(text.startsWith(`comment:\n${comment}\n`), name);
        assert.match(text, /\[tool result truncated:/u, name);
        assert.match(text, /^stdoutProjectionClipped=true$/mu, name);
        assert.match(text, /Do not rerun the command or resend input/u, name);
        assert.match(
            text,
            /Observe the existing task with its returned ID and cursor; omit input/u,
            name,
        );
        assert.ok(text.includes("task=process-1"), name);
        assert.ok(text.includes(`cursor=${JSON.stringify(result.cursor)}`), name);
        assert.doesNotMatch(text, /^waitReason=/mu, name);
        assert.match(text, /^warning=stdout artifact could not be persisted: disk full$/mu, name);
        assert.ok(text.length <= 12_000, name);
    }
});

test("Agent guides observation when worker truncation leaves no inline output or recovery path", () => {
    const text = projectAgentModelToolResult("task_input", {
        termination: "running",
        task: { id: "process-1", status: "running", pty: true },
        cursor: "tc2_cHJvY2Vzcy0xOjE6MTAwMDA6MA",
        stdout: "",
        stdoutTruncated: true,
        stderr: "",
        stderrTruncated: false,
        artifactWarnings: ["stdout artifact unavailable: Process Host capture limit reached"],
    });

    assert.match(text, /^stdoutTruncated=true$/mu);
    assert.match(text, /Do not rerun the command or resend input/u);
    assert.match(text, /Observe the existing task with its returned ID and cursor; omit input/u);
    assert.doesNotMatch(text, /stderrTruncated=true/u);
});

test("Agent keeps artifact recovery available alongside an unrecoverable clipped stream", () => {
    const text = projectAgentModelToolResult("devshell_bash_run", {
        termination: "running",
        task: { id: "process-1", status: "running", pty: false },
        cursor: "tc2_cHJvY2Vzcy0xOjE6NTAwMDo1MDAw",
        stdout: "x".repeat(5_000),
        stdoutPath: "/.devshell/tool-results/retained/stdout",
        stderr: "y".repeat(5_000),
        artifactWarnings: ["stderr artifact could not be persisted: disk full"],
    });

    assert.match(text, /^stdoutRecovery=\/\.devshell\/tool-results\/retained\/stdout$/mu);
    assert.match(text, /^stderrProjectionClipped=true$/mu);
    assert.doesNotMatch(text, /stdoutProjectionClipped=true|rerun with narrower output/u);
    assert.match(text, /Do not rerun the command or resend input/u);
    assert.match(text, /Observe the existing task with its returned ID and cursor; omit input/u);
});

test("Agent exposes uncertain durable Wait registration without suggesting replay", () => {
    const text = projectAgentModelToolResult("bash_run", {
        termination: "running",
        task: { id: "task-started", status: "running" },
        cursor: "tc3_cursor",
        waitError: {
            code: "wait.registrationFailed",
            message:
                "Durable Wait registration was not confirmed. Continue with task_input using the returned task ID and cursor; do not repeat the original call.",
        },
    });
    assert.match(
        text,
        /^waitError=\{"code":"wait.registrationFailed","message":"Durable Wait registration was not confirmed\. Continue with task_input using the returned task ID and cursor; do not repeat the original call\."\}$/mu,
    );
    assert.match(text, /Continue with task_input/u);
    assert.doesNotMatch(text, /rerun the original call/u);
});

test("model projection preserves successful and failed creation handles when comments exhaust the budget", () => {
    const taskId = "process-00000000-0000-4000-8000-000000000001";
    const comment = ["user instruction ".repeat(20_000)];
    assert.match(
        projectAgentModelToolResult("bash_run", {
            task: { id: taskId },
            termination: "running",
            comment,
        }),
        new RegExp(`^task=${taskId}\\n`, "u"),
    );
    assert.match(
        projectAgentModelToolResult("task_manage", {
            comment,
            error: {
                code: "process.hostFailed",
                message: "read failed",
                retryable: false,
                details: { taskId, taskStart: "confirmed" },
            },
        }),
        new RegExp(`^taskId=${taskId} taskStart=confirmed.*do not repeat the creation call`, "u"),
    );
});

test("task observation keeps its cursor and terminal outcome when comments consume the result budget", () => {
    const taskId = "process-00000000-0000-4000-8000-000000000001";
    const cursor = "tc3_resume";
    const comment = ["x".repeat(13_000)];
    const text = projectAgentModelToolResult("task_input", {
        task: { id: taskId, status: "exited" },
        cursor,
        termination: "exited",
        exitCode: 0,
        waitReason: "terminal",
        stdoutPath: "/.devshell/tool-results/example/stdout",
        comment,
    });
    assert.match(text, /^task=process-/u);
    assert.ok(text.includes('cursor="tc3_resume"'));
    assert.doesNotMatch(text, /termination=exited/u);
    assert.ok(text.includes("exitCode=0"));
    assert.ok(text.includes("stdoutRecovery=/.devshell/tool-results/example/stdout"));
    const cancelled = projectAgentModelToolResult("task_input", {
        error: {
            code: "core.toolCallCancelled",
            message: "cancelled",
            retryable: false,
            details: { taskId, cursor },
        },
        comment,
    });
    assert.match(cancelled, /^taskId=process-/u);
    assert.ok(cancelled.includes('cursor="tc3_resume"'));
    assert.ok(cancelled.includes("omit input"));
});

test("Agent model tool projection defaults to code_eval + auto-remote while hiding environ_remote", () => {
    const catalog: AgentToolDefinition[] = [
        {
            name: "bash_run",
            description: "Run shell commands",
            inputSchema: {
                type: "object",
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                    explanation: { type: "string" },
                    purpose: { type: "string" },
                },
                required: ["command", "ctxId"],
            },
        },
        {
            name: "code_eval",
            description: "Run QuickJS Code Mode",
            inputSchema: {
                type: "object",
                properties: {
                    ctxId: { type: "string" },
                    describe: { type: "string" },
                    instance: { type: "string" },
                    source: { type: "string" },
                },
                required: ["ctxId"],
            },
        },
        {
            name: "environ_info",
            description: "Initialize context",
            inputSchema: {
                type: "object",
                properties: { workspace: { type: "string" } },
            },
        },
        {
            name: "environ_remote",
            description: "Attach or mask remote instances",
            inputSchema: {
                type: "object",
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                },
                required: ["command", "ctxId"],
            },
        },
        {
            name: "workspace_goal",
            description: "UI goal widget",
            inputSchema: { type: "object", properties: {} },
        },
    ];

    const defaultTools = projectAgentModelTools(catalog);
    assert.deepEqual(
        defaultTools.map((t) => t.name),
        ["bash_run", "code_eval"],
    );
    const defaultBashProps = (
        defaultTools[0]!.inputSchema as { properties?: Record<string, unknown> }
    ).properties!;
    assert.equal(defaultBashProps.ctxId, undefined);
    assert.ok(defaultBashProps.instance !== undefined);
    assert.equal(defaultBashProps.purpose, undefined);
    assert.equal(defaultBashProps.explanation, undefined);
    const defaultCodeProps = (
        defaultTools[1]!.inputSchema as { properties?: Record<string, unknown> }
    ).properties!;
    assert.equal(defaultCodeProps.ctxId, undefined);
    assert.equal(defaultCodeProps.instance, undefined);
    assert.ok(defaultCodeProps.source !== undefined);

    const localOnlyTools = projectAgentModelTools(catalog, {
        codeMode: false,
        remoteManagement: false,
    });
    assert.deepEqual(
        localOnlyTools.map((t) => t.name),
        ["bash_run"],
    );
    const localBashProps = (
        localOnlyTools[0]!.inputSchema as { properties?: Record<string, unknown> }
    ).properties!;
    assert.equal(localBashProps.instance, undefined);
});

test("Agent code_eval and environ_info results project into compact plain text", () => {
    const evalText = projectAgentModelToolResult("code_eval", {
        hasValue: true,
        logs: [{ level: "log", text: "step 1", timestampMs: 123 }],
        meta: {
            callId: "code_abc",
            durationMs: 42,
            toolCalls: 3,
            truncatedLogs: false,
            truncatedValue: false,
        },
        mode: "eval",
        value: { ok: true, count: 4 },
    });
    assert.match(evalText, /^durationMs=42 toolCalls=3$/mu);
    assert.match(evalText, /logs:\n\[log\] step 1/u);
    assert.match(evalText, /---\n\{"ok":true,"count":4\}/u);
    assert.doesNotMatch(evalText, /value:\n|code_abc|truncatedLogs|truncatedValue/u);

    const evalNoLogs = projectAgentModelToolResult("code_eval", {
        hasValue: true,
        logs: [],
        meta: {
            callId: "code_def",
            durationMs: 12,
            toolCalls: 1,
            truncatedLogs: false,
            truncatedValue: false,
        },
        mode: "eval",
        value: { stdout: "ok" },
    });
    assert.equal(evalNoLogs, 'durationMs=12 toolCalls=1\n{"stdout":"ok"}');

    const describeText = projectAgentModelToolResult("code_eval", {
        dts: "declare namespace devshell { const file: unknown; }",
        mode: "describe",
        namespaces: ["file", "bash"],
    });
    assert.match(describeText, /^namespaces=file,bash$/mu);
    assert.ok(describeText.includes("declare namespace devshell"));

    const environText = projectAgentModelToolResult("environ_info", {
        comment: ["Memory: /tmp/mem"],
        ctxId: "ctx-123",
    });
    assert.match(environText, /^comment:\nMemory: \/tmp\/mem\nctxId=ctx-123$/u);
});

test("Agent task handles map short integer IDs and manage default cursors across bash_run, task_input, task_inspect, and task_manage", () => {
    const taskHandles = new AgentTaskHandleRegistry();

    // 1. bash_run returns a running task -> assigns handle 1, hides opaque cursor.
    const bashText = projectAgentModelToolResult(
        "bash_run",
        {
            cursor: "tc3_cursor_1",
            stdout: "server listening\n",
            stderr: "",
            task: { id: "process-550e8400-e29b-41d4-a716-446655440000", status: "running" },
            termination: "running",
        },
        { taskHandles },
    );
    assert.match(bashText, /^task=1$/mu);
    assert.doesNotMatch(bashText, /process-550e8400/u);
    assert.doesNotMatch(bashText, /cursor=/u);
    assert.equal(taskHandles.getById(1)?.cursor, "tc3_cursor_1");

    // 2. Streaming progress update must NOT overwrite committed cursor.
    const progressText = projectAgentModelToolResult(
        "task_input",
        {
            cursor: "tc3_partial_do_not_commit",
            stdout: "streaming...",
            stderr: "",
            task: { id: "process-550e8400-e29b-41d4-a716-446655440000", status: "running" },
            termination: "running",
        },
        { taskHandles, updateCursor: false },
    );
    assert.match(progressText, /^task=1$/mu);
    assert.equal(taskHandles.getById(1)?.cursor, "tc3_cursor_1");

    // 3. Routine poll with handle `1` auto-resolves UUID and injects stored cursor.
    assert.equal(hasExplicitAgentTaskCursor("task_input", { task: 1 }), false);
    const pollInput = prepareAgentModelToolInput("task_input", { task: 1 }, { taskHandles });
    assert.deepEqual(pollInput, {
        cursor: "tc3_cursor_1",
        task: "process-550e8400-e29b-41d4-a716-446655440000",
    });

    // 4. Final poll advances cursor to tc3_cursor_2.
    projectAgentModelToolResult(
        "task_input",
        {
            cursor: "tc3_cursor_2",
            stdout: "next line\n",
            stderr: "",
            task: { id: "process-550e8400-e29b-41d4-a716-446655440000", status: "running" },
            termination: "running",
        },
        { taskHandles, updateCursor: true },
    );
    assert.equal(taskHandles.getById(1)?.cursor, "tc3_cursor_2");

    // 5. Passing cursor: "" explicitly replays from byte 0 (omits cursor to Worker).
    assert.equal(hasExplicitAgentTaskCursor("task_input", { task: 1, cursor: "" }), false);
    const replayInput = prepareAgentModelToolInput(
        "task_input",
        { cursor: "", task: 1 },
        { taskHandles },
    );
    assert.deepEqual(replayInput, {
        task: "process-550e8400-e29b-41d4-a716-446655440000",
    });

    // 6. Explicit non-empty cursor passes through and does not regress default cursor when updateCursor=false.
    assert.equal(hasExplicitAgentTaskCursor("task_input", { cursor: "tc3_old", task: 1 }), true);
    const explicitInput = prepareAgentModelToolInput(
        "task_input",
        { cursor: "tc3_old", task: 1 },
        { taskHandles },
    );
    assert.deepEqual(explicitInput, {
        cursor: "tc3_old",
        task: "process-550e8400-e29b-41d4-a716-446655440000",
    });

    // 7. task_inspect and task_manage resolve handles in input and rewrite IDs in output.
    assert.deepEqual(prepareAgentModelToolInput("task_inspect", { task: 1 }, { taskHandles }), {
        task: "process-550e8400-e29b-41d4-a716-446655440000",
    });
    const inspectText = projectAgentModelToolResult(
        "task_inspect",
        {
            alternateScreen: false,
            cols: 120,
            cursorCol: 0,
            cursorRow: 0,
            humanControl: false,
            rows: 36,
            seq: 5,
            state: "running",
            task: "process-550e8400-e29b-41d4-a716-446655440000",
            text: "$ ",
        },
        { taskHandles },
    );
    assert.equal(JSON.parse(inspectText).task, 1);

    const createText = projectAgentModelToolResult(
        "task_manage",
        {
            cursor: "tc3_term_init",
            task: {
                id: "process-terminal-2",
                kind: "terminal",
                persistent: true,
                pty: true,
                state: "running",
            },
        },
        { taskHandles },
    );
    const created = JSON.parse(createText);
    assert.equal(created.task.id, 2);
    assert.equal(created.cursor, undefined);
    assert.equal(taskHandles.getById(2)?.cursor, "tc3_term_init");

    const listText = projectAgentModelToolResult(
        "task_manage",
        {
            tasks: [
                { id: "process-550e8400-e29b-41d4-a716-446655440000", state: "running" },
                { id: "process-external-3", state: "running" },
            ],
        },
        { taskHandles },
    );
    assert.deepEqual(
        JSON.parse(listText).tasks.map((entry: { id: number }) => entry.id),
        [1, 3],
    );

    assert.deepEqual(
        prepareAgentModelToolInput("task_manage", { command: "close", task: 2 }, { taskHandles }),
        { command: "close", task: "process-terminal-2" },
    );
    const closeText = projectAgentModelToolResult(
        "task_manage",
        { killRequested: true, state: "exited", taskId: "process-terminal-2" },
        { taskHandles },
    );
    assert.equal(JSON.parse(closeText).taskId, 2);

    // 8. Cancelled error details register resume cursor and project numeric handle.
    const cancelText = projectAgentModelToolResult(
        "task_input",
        {
            error: {
                code: "core.toolCallCancelled",
                details: {
                    cursor: "tc3_resume_3",
                    taskId: "process-external-3",
                },
                message: "cancelled",
                retryable: false,
            },
        },
        { taskHandles },
    );
    assert.match(cancelText, /"taskId": 3/u);
    assert.doesNotMatch(cancelText, /tc3_resume_3/u);
    assert.equal(taskHandles.getById(3)?.cursor, "tc3_resume_3");
});

test("Agent taskHandles auto-fills missing remote instance and rejects conflicting instance", () => {
    const taskHandles = new AgentTaskHandleRegistry();
    const primaryBash = projectAgentModelToolResult(
        "bash_run",
        {
            cursor: "c-local",
            stdout: "local-out\n",
            task: { id: "build" },
            termination: "running",
        },
        { defaultInstance: "local", taskHandles },
    );
    assert.match(primaryBash, /^task=1$/mu);

    const remoteBash = projectAgentModelToolResult(
        "bash_run",
        {
            cursor: "c-box-a",
            stdout: "remote-out\n",
            task: { id: "build" },
            termination: "running",
        },
        { defaultInstance: "local", instance: "box-a", taskHandles },
    );
    assert.match(remoteBash, /^task=2 instance=box-a$/mu);

    // Polling remote handle without explicit instance auto-fills instance="box-a"
    assert.deepEqual(
        prepareAgentModelToolInput(
            "task_input",
            { task: 2 },
            { defaultInstance: "local", taskHandles },
        ),
        { cursor: "c-box-a", instance: "box-a", task: "build" },
    );

    // Explicit matching instance works
    assert.deepEqual(
        prepareAgentModelToolInput(
            "task_manage",
            { command: "close", instance: "box-a", task: 2 },
            { defaultInstance: "local", taskHandles },
        ),
        { command: "close", instance: "box-a", task: "build" },
    );

    // Explicit conflicting instance throws
    assert.throws(
        () =>
            prepareAgentModelToolInput(
                "task_input",
                { instance: "box-b", task: 2 },
                { defaultInstance: "local", taskHandles },
            ),
        /Task handle 2 belongs to instance "box-a", not "box-b"/u,
    );
    assert.throws(
        () =>
            prepareAgentModelToolInput(
                "task_inspect",
                { instance: "box-a", task: 1 },
                { defaultInstance: "local", taskHandles },
            ),
        /Task handle 1 belongs to the primary instance, not "box-a"/u,
    );
});

test("Agent taskHandles projection switches task parameters to integer and keeps core catalog compact", () => {
    const rawCatalog: AgentToolDefinition[] = [
        {
            name: "bash_run",
            description: "Verbose bash description.",
            inputSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    command: { minLength: 1, type: "string" },
                    cwd: { default: null, minLength: 1, type: ["string", "null"] },
                    env: {
                        additionalProperties: { type: ["string", "null"] },
                        default: {},
                        type: "object",
                    },
                    pty: { default: false, type: "boolean" },
                    waitMs: {
                        default: null,
                        maximum: 3_600_000,
                        minimum: 0,
                        type: ["integer", "null"],
                    },
                },
                required: ["command"],
                title: "BashRunParams",
                type: "object",
            },
        },
        {
            name: "task_input",
            description: "Verbose task_input description.",
            inputSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    cursor: { default: null, type: ["string", "null"] },
                    input: {
                        default: null,
                        items: { type: "string" },
                        type: ["array", "null"],
                    },
                    literal: { default: false, type: "boolean" },
                    task: { minLength: 1, type: "string" },
                    untilExit: { default: false, type: "boolean" },
                    waitMs: {
                        default: null,
                        maximum: 3_600_000,
                        minimum: 0,
                        type: ["integer", "null"],
                    },
                },
                required: ["task"],
                title: "TaskInputParams",
                type: "object",
            },
        },
        {
            name: "task_manage",
            description: "Verbose task_manage description.",
            inputSchema: {
                $defs: {
                    TaskManageCommand: {
                        enum: ["list", "create", "close"],
                        type: "string",
                    },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    cols: { default: null, maximum: 1000, minimum: 1, type: ["integer", "null"] },
                    command: { $ref: "#/$defs/TaskManageCommand" },
                    cwd: { default: null, minLength: 1, type: ["string", "null"] },
                    name: { default: null, maxLength: 64, minLength: 1, type: ["string", "null"] },
                    rows: { default: null, maximum: 1000, minimum: 1, type: ["integer", "null"] },
                    shell: { default: null, minLength: 1, type: ["string", "null"] },
                    task: { default: null, minLength: 1, type: ["string", "null"] },
                },
                required: ["command"],
                title: "ManageParams",
                type: "object",
            },
        },
        {
            name: "task_inspect",
            description: "Verbose task_inspect description.",
            inputSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    task: { minLength: 1, type: "string" },
                },
                required: ["task"],
                title: "InspectParams",
                type: "object",
            },
        },
        {
            name: "file_read",
            description: "Verbose file_read description.",
            inputSchema: {
                $defs: {
                    FileReadRequest: {
                        additionalProperties: false,
                        properties: {
                            path: { minLength: 1, type: "string" },
                            selector: { minLength: 1, type: ["string", "null"] },
                            view: { $ref: "#/$defs/FileReadView", default: "auto" },
                        },
                        required: ["path"],
                        type: "object",
                    },
                    FileReadView: {
                        oneOf: [
                            { const: "auto", type: "string" },
                            { const: "content", type: "string" },
                            { const: "metadata", type: "string" },
                            { const: "outline", type: "string" },
                            { const: "raw", description: "Raw", type: "string" },
                        ],
                    },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    files: {
                        items: { $ref: "#/$defs/FileReadRequest" },
                        minItems: 1,
                        type: "array",
                    },
                },
                required: ["files"],
                title: "FileReadBatchInput",
                type: "object",
            },
        },
        {
            name: "file_edit",
            description: "Verbose file_edit description.",
            inputSchema: {
                $defs: {
                    FileChangeResultDetail: {
                        enum: ["summary", "diff"],
                        type: "string",
                    },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    changes: { minLength: 1, type: "string" },
                    resultDetail: { $ref: "#/$defs/FileChangeResultDetail" },
                },
                required: ["changes"],
                title: "FileChangeSetInput",
                type: "object",
            },
        },
        {
            name: "file_glob",
            description: "Verbose file_glob description.",
            inputSchema: {
                $defs: {
                    GlobType: { enum: ["file", "directory", "any"], type: "string" },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    cursor: { minLength: 1, type: ["string", "null"] },
                    gitignore: { type: ["boolean", "null"] },
                    hidden: { type: ["boolean", "null"] },
                    maxDepth: { minimum: 1, type: ["integer", "null"] },
                    patterns: { items: { type: "string" }, minItems: 1, type: ["array", "null"] },
                    type: { anyOf: [{ $ref: "#/$defs/GlobType" }, { type: "null" }] },
                },
                title: "FileGlobInput",
                type: "object",
            },
        },
        {
            name: "file_grep",
            description: "Verbose file_grep description.",
            inputSchema: {
                $defs: {
                    SearchSyntax: { enum: ["literal", "regex"], type: "string" },
                },
                $schema: "https://json-schema.org/draft/2020-12/schema",
                additionalProperties: false,
                properties: {
                    caseSensitive: { type: ["boolean", "null"] },
                    context: { maximum: 20, minimum: 0, type: ["integer", "null"] },
                    cursor: { minLength: 1, type: ["string", "null"] },
                    gitignore: { type: ["boolean", "null"] },
                    hidden: { type: ["boolean", "null"] },
                    paths: { items: { type: "string" }, minItems: 1, type: ["array", "null"] },
                    pattern: { minLength: 1, type: ["string", "null"] },
                    startLine: { minimum: 1, type: ["integer", "null"] },
                    syntax: { anyOf: [{ $ref: "#/$defs/SearchSyntax" }, { type: "null" }] },
                },
                title: "FileGrepInput",
                type: "object",
            },
        },
        {
            name: "code_eval",
            description: "Verbose code_eval description.",
            inputSchema: {
                additionalProperties: false,
                properties: {
                    describe: { type: "string" },
                    filter: { type: "string" },
                    source: { minLength: 1, type: "string" },
                    timeoutMs: { maximum: 600_000, minimum: 1, type: "integer" },
                },
                type: "object",
            },
        },
    ];

    const projected = projectAgentModelTools(rawCatalog, {
        codeMode: true,
        taskHandles: true,
    });
    assert.equal(projected.length, 9);

    for (const tool of projected) {
        const serialized = JSON.stringify(tool.inputSchema);
        assert.doesNotMatch(
            serialized,
            /"\$schema"|"\$defs"|"title"|"default"|"minLength":1|"minItems":1|"additionalProperties":false/u,
            tool.name,
        );
    }

    const codeEval = projected.find((entry) => entry.name === "code_eval")!;
    assert.match(codeEval.description, /devshell\.file\.glob/u);
    assert.match(codeEval.description, /devshell\.file\.read/u);
    assert.match(codeEval.description, /devshell\.bash\.run/u);
    assert.match(codeEval.description, /devshell\.mcp\(p\)\.<tool>\(args\)/u);

    for (const name of ["task_input", "task_inspect", "task_manage"]) {
        const tool = projected.find((entry) => entry.name === name)!;
        const props = (tool.inputSchema as { properties: Record<string, { type: string }> })
            .properties;
        assert.equal(props.task?.type, "integer", name);
    }

    const taskManage = projected.find((entry) => entry.name === "task_manage")!;
    const taskManageSchema = taskManage.inputSchema as {
        oneOf?: unknown;
        anyOf?: unknown;
        properties: Record<string, { description?: string; enum?: string[]; type?: string }>;
        required?: string[];
        type: string;
    };
    assert.equal(taskManageSchema.type, "object");
    assert.equal(taskManageSchema.oneOf, undefined);
    assert.equal(taskManageSchema.anyOf, undefined);
    assert.deepEqual(taskManageSchema.required, ["command"]);
    assert.deepEqual(taskManageSchema.properties.command?.enum, ["list", "create", "close"]);
    assert.equal(taskManageSchema.properties.task?.type, "integer");
    assert.equal(taskManageSchema.properties.task?.description, "Handle for close.");
    assert.equal("shell" in taskManageSchema.properties, false);
    assert.equal("cols" in taskManageSchema.properties, false);
    assert.equal("rows" in taskManageSchema.properties, false);

    // Remote management must preserve `instance` on task_manage while still hiding shell/cols/rows.
    const remoteTaskManage = projectAgentModelTools(
        [
            {
                ...rawCatalog.find((entry) => entry.name === "task_manage")!,
                inputSchema: {
                    ...(rawCatalog.find((entry) => entry.name === "task_manage")!
                        .inputSchema as Record<string, unknown>),
                    properties: {
                        ...(
                            rawCatalog.find((entry) => entry.name === "task_manage")!
                                .inputSchema as { properties: Record<string, unknown> }
                        ).properties,
                        instance: { type: "string" },
                    },
                },
            },
        ],
        { remoteManagement: true, taskHandles: true },
    )[0]!;
    const remoteTaskManageProps = (
        remoteTaskManage.inputSchema as { properties: Record<string, { type?: string }> }
    ).properties;
    assert.equal(remoteTaskManageProps.instance?.type, "string");
    assert.equal(remoteTaskManageProps.task?.type, "integer");
    assert.equal("shell" in remoteTaskManageProps, false);
    assert.equal("cols" in remoteTaskManageProps, false);
    assert.equal("rows" in remoteTaskManageProps, false);

    const taskInput = projected.find((entry) => entry.name === "task_input")!;
    const taskInputProps = (
        taskInput.inputSchema as {
            properties: Record<
                string,
                { description?: string; items?: { type?: string }; type?: string }
            >;
        }
    ).properties;
    assert.equal(taskInputProps.input?.type, "array");
    assert.equal(taskInputProps.input?.items?.type, "string");
    assert.match(taskInputProps.input?.description ?? "", /tmux send-keys/u);
    assert.equal(taskInputProps.literal?.type, "boolean");
    assert.match(taskInputProps.literal?.description ?? "", /tmux send-keys -l/u);

    const bash = projected.find((entry) => entry.name === "bash_run")!;
    const bashProps = (bash.inputSchema as { properties: Record<string, Record<string, unknown>> })
        .properties;
    assert.deepEqual(bashProps.env?.additionalProperties, { type: ["string", "null"] });

    // Regression budget guard: keep full 8 core tools + code_eval compact (both local-only and remote-enabled).
    const coreOnly = projected.filter((tool) => tool.name !== "code_eval");
    const coreBytes = JSON.stringify(coreOnly).length;
    const allBytes = JSON.stringify(projected).length;
    assert.ok(
        coreBytes <= 6_400,
        `Core 8 remote-enabled projected schemas grew too large: ${coreBytes} chars`,
    );
    assert.ok(
        allBytes <= 7_300,
        `Core 8 + code_eval remote-enabled projected schemas grew too large: ${allBytes} chars`,
    );

    const localProjected = projectAgentModelTools(rawCatalog, {
        codeMode: true,
        remoteManagement: false,
        taskHandles: true,
    });
    const localCoreBytes = JSON.stringify(
        localProjected.filter((tool) => tool.name !== "code_eval"),
    ).length;
    const localAllBytes = JSON.stringify(localProjected).length;
    assert.ok(
        localCoreBytes <= 5_400,
        `Core 8 local projected schemas grew too large: ${localCoreBytes} chars`,
    );
    assert.ok(
        localAllBytes <= 6_300,
        `Core 8 + code_eval local projected schemas grew too large: ${localAllBytes} chars`,
    );
});

test("Agent model tool result renderers honor custom maxCharacters semanticBudget across all tools", () => {
    const maxCharacters = 800;

    const readText = projectAgentModelToolResult(
        "file_read",
        {
            files: [
                {
                    path: "src/app.ts",
                    view: "content",
                    content: "1:" + "a".repeat(3_000),
                },
            ],
        },
        { maxCharacters },
    );
    assert.ok(readText.length <= maxCharacters, `file_read length=${readText.length}`);
    assert.match(readText, /semantic preview clipped/u);
    assert.match(readText, /projectionClipped=true/u);

    const globText = projectAgentModelToolResult(
        "file_glob",
        {
            entries: Array.from({ length: 120 }, (_, index) => ({
                path: `packages/example/src/module-${index}.ts`,
                type: "file",
            })),
        },
        { maxCharacters },
    );
    assert.ok(globText.length <= maxCharacters, `file_glob length=${globText.length}`);
    assert.match(globText, /semantic preview clipped/u);
    assert.match(globText, /projectionClipped=true/u);

    const grepText = projectAgentModelToolResult(
        "file_grep",
        {
            files: [
                {
                    path: "src/search.ts",
                    content: Array.from(
                        { length: 100 },
                        (_, i) => `*${i + 1}:${"m".repeat(40)}`,
                    ).join("\n"),
                },
            ],
        },
        { maxCharacters },
    );
    assert.ok(grepText.length <= maxCharacters, `file_grep length=${grepText.length}`);
    assert.match(grepText, /semantic preview clipped/u);
    assert.match(grepText, /projectionClipped=true/u);

    const remoteText = projectAgentModelToolResult(
        "environ_remote",
        {
            command: "list",
            details: "d".repeat(3_000),
            message: "Remote instances:",
        },
        { maxCharacters },
    );
    assert.ok(remoteText.length <= maxCharacters, `environ_remote length=${remoteText.length}`);
    assert.match(remoteText, /semantic preview clipped/u);

    const describeText = projectAgentModelToolResult(
        "code_eval",
        {
            dts: "declare namespace devshell {\n" + "  export const x: string;\n".repeat(120) + "}",
            mode: "describe",
            namespaces: ["file"],
        },
        { maxCharacters },
    );
    assert.ok(
        describeText.length <= maxCharacters,
        `code_eval describe length=${describeText.length}`,
    );
    assert.match(describeText, /semantic preview clipped/u);
    assert.match(describeText, /projectionClipped=true/u);

    const evalText = projectAgentModelToolResult(
        "code_eval",
        {
            hasValue: true,
            logs: Array.from({ length: 40 }, (_, i) => ({
                level: "log",
                text: `log-entry-${i}-${"L".repeat(30)}`,
                timestampMs: i,
            })),
            meta: { durationMs: 10, toolCalls: 2 },
            mode: "eval",
            value: "V".repeat(3_000),
        },
        { maxCharacters },
    );
    assert.ok(evalText.length <= maxCharacters, `code_eval eval length=${evalText.length}`);
    assert.match(evalText, /logsProjectionClipped=true/u);
    assert.match(evalText, /valueProjectionClipped=true/u);
});

test("Agent schema projection honors empty-string omission in _meta.devshell.mcp.inputHints", () => {
    const tools = projectAgentModelTools([
        {
            name: "bash_run",
            description: "Run shell command",
            _meta: {
                devshell: {
                    mcp: {
                        inputHints: {
                            customVerboseField: "",
                            keptHintField: "Compact hint.",
                        },
                    },
                },
            },
            inputSchema: {
                type: "object",
                properties: {
                    command: { type: "string" },
                    customVerboseField: {
                        description: "Verbose doc that should be omitted by empty hint",
                        type: "string",
                    },
                    keptHintField: {
                        description: "Original doc",
                        type: "string",
                    },
                },
                required: ["command"],
            },
        },
    ]);
    const props = (
        tools[0]!.inputSchema as {
            properties: Record<string, { description?: string }>;
        }
    ).properties;
    assert.equal(props.customVerboseField?.description, undefined);
    assert.equal(props.keptHintField?.description, "Compact hint.");
});
