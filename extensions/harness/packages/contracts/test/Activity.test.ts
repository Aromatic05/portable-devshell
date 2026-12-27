import assert from "node:assert/strict";
import test from "node:test";
import {
    ACTIVE_RUN_STATES,
    applyStepItemDelta,
    extractThreadActivityFromItems,
    type StepItem,
    type ToolCallStepItem,
    type TurnRecord,
} from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const NOW = "2026-12-27T00:00:00.000Z";

const mkTool = (
    id: string,
    toolName: string,
    input: ToolCallStepItem["input"],
    extra: Partial<ToolCallStepItem> = {},
): ToolCallStepItem => ({
    id,
    seq: 1,
    threadId: "thr-1",
    turnId: "turn-1",
    createdAt: NOW,
    kind: "tool_call",
    callId: `call-${id}`,
    toolName,
    source: "builtin",
    status: "completed",
    input,
    ...extra,
});
const mkTurn = (id: string, state: TurnRecord["state"]): TurnRecord => ({
    id,
    threadId: "thr-1",
    state,
    inputText: "run",
    mode: "followUp",
    startedAt: NOW,
});

test("extractThreadActivityFromItems does not leak foreground stdout mentioning background task phrases", () => {
    const res = extractThreadActivityFromItems(
        [
            mkTool(
                "fg-grep",
                "run_command",
                { CommandLine: "grep -n 'running as a background task' Activity.ts" },
                {
                    output: "31: const BG_CMD_OUTPUT_RE = /running as a background task|background task with task id/iu;\n",
                },
            ),
            mkTool(
                "fg-echo",
                "bash",
                { command: "echo 'note: background task with task id foo'" },
                { output: "note: background task with task id foo" },
            ),
        ],
        { turns: [mkTurn("turn-1", "running")], threadRunState: "running" },
    );
    deq([res.backgroundTasks.length, res.totalToolCalls], [0, 2]);
});

test("extractThreadActivityFromItems drops non-daemon background commands when turn completes or newer turn starts, while keeping daemons", () => {
    const items: StepItem[] = [
        mkTool(
            "bg-cmd",
            "run_command",
            { CommandLine: "pnpm test", toolSummary: "Run test suite" },
            { turnId: "turn-1", output: "Command is running as a background task\nTaskId: bg-42" },
        ),
        mkTool(
            "daemon-cmd",
            "run_command",
            { CommandLine: "pnpm dev", IsDaemon: true, toolSummary: "Dev server" },
            { turnId: "turn-1", output: "Background task with task id: srv-1" },
        ),
    ];
    const cases: ReadonlyArray<
        [readonly StepItem[], TurnRecord[], "running" | "idle", readonly string[]]
    > = [
        [items, [mkTurn("turn-1", "running")], "running", ["bg-42", "srv-1"]],
        [items, [mkTurn("turn-1", "completed")], "idle", ["srv-1"]],
        [
            [...items, mkTool("later-tool", "read_file", { Path: "a.ts" }, { turnId: "turn-2" })],
            [mkTurn("turn-1", "running"), mkTurn("turn-2", "running")],
            "running",
            ["srv-1"],
        ],
    ];
    for (const [it, turns, threadRunState, expIds] of cases)
        deq(
            extractThreadActivityFromItems(it, { turns, threadRunState }).backgroundTasks.map(
                (t) => t.id,
            ),
            expIds,
        );
});

test("extractThreadActivityFromItems unwraps Codex dot-prefixed MCP tools and tracks subagent.close_agent receiverThreadIds", () => {
    const res = extractThreadActivityFromItems(
        [
            mkTool(
                "codex-wait",
                "devshell-harness.event_wait",
                { events: [{ kind: "task", taskId: "build-9", on: "exit" }] },
                { status: "running" },
            ),
            mkTool(
                "codex-bg-bash",
                "devshell-harness.ds_bash_run",
                { command: "npm run watch" },
                { output: "task=watch-1" },
            ),
            mkTool(
                "codex-spawn",
                "subagent.spawn_agent (explorer)",
                { role: "explorer", receiverThreadIds: ["sub-thr-1"] },
                { output: "spawned" },
            ),
            mkTool(
                "codex-spawn-live",
                "subagent.spawn_agent (builder)",
                { role: "builder", receiverThreadIds: ["sub-thr-2"] },
                { output: "spawned" },
            ),
            mkTool("codex-close", "subagent.close_agent", { receiverThreadIds: ["sub-thr-1"] }),
        ],
        { turns: [mkTurn("turn-1", "running")], threadRunState: "running" },
    );
    deq(
        res.backgroundTasks.map((t) => [t.kind, t.detail, t.label, t.id]),
        [
            ["wait", "event_wait", "task build-9 (exit)", "codex-wait"],
            ["task", "watch-1", "npm run watch", "watch-1"],
        ],
    );
    deq(
        res.subagents.map((s) => [s.label, s.conversationId, s.status]),
        [
            ["explorer", "sub-thr-1", "done"],
            ["builder", "sub-thr-2", "running"],
        ],
    );
});

test("ACTIVE_RUN_STATES and applyStepItemDelta apply deltas purely and preserve identity on no-op", () => {
    deq(ACTIVE_RUN_STATES, ["queued", "starting", "running", "waiting_approval", "settling"]);
    const base = { id: "i1", threadId: "thr-1", turnId: "turn-1", seq: 1, createdAt: NOW };
    const ev = (
        ov: Partial<Extract<Parameters<typeof applyStepItemDelta>[1], { type: "item.delta" }>>,
    ) => ({
        type: "item.delta" as const,
        threadId: "thr-1",
        turnId: "turn-1",
        itemId: "i1",
        field: "text" as const,
        ...ov,
    });

    const asst: StepItem = { ...base, kind: "assistant_message", text: "Hi", streaming: true };
    eq(applyStepItemDelta(asst, ev({ delta: undefined })), asst);
    deq(applyStepItemDelta(asst, ev({ delta: "!", streaming: false })), {
        ...asst,
        text: "Hi!",
        streaming: false,
    });
    const user: StepItem = { ...base, kind: "user_message", text: "Go" };
    eq(applyStepItemDelta(user, ev({ delta: "" })), user);
    eq((applyStepItemDelta(user, ev({ delta: "!" })) as typeof user).text, "Go!");

    const tc = mkTool("i1", "ds_bash_run", {}, { status: "running", output: "a" });
    eq(applyStepItemDelta(tc, ev({ field: "output", delta: undefined })), tc);
    const tc2 = applyStepItemDelta(
        tc,
        ev({ field: "output", delta: "bcde", status: "completed", durationMs: 12 }),
        (s) => s.slice(-3),
    ) as ToolCallStepItem;
    deq([tc2.output, tc2.status, tc2.durationMs], ["cde", "completed", 12]);
    const tcRep = applyStepItemDelta(
        tc2,
        ev({ field: "output", delta: "fresh", replace: true }),
    ) as ToolCallStepItem;
    eq(tcRep.output, "fresh");
    const tcErr = applyStepItemDelta(
        tc,
        ev({ field: "error", delta: "boom", status: "failed" }),
    ) as ToolCallStepItem;
    deq([tcErr.error, tcErr.status], ["boom", "failed"]);
});

test("extractThreadActivityFromItems strips single-underscore MCP prefixes, unwraps native tool_call -> inner, and accepts numeric task IDs", () => {
    const items: StepItem[] = [
        mkTool(
            "acp-bg",
            "mcp_devshell-harness_ds_bash_run",
            { command: "pnpm dev" },
            { output: "task=101" },
        ),
        mkTool("acp-proxy-kill", "mcp_devshell-harness_tool_call", {
            name: "ds_task_manage",
            arguments: { action: "kill", task: 101 },
        }),
        mkTool(
            "native-bg-live",
            "tool_call -> ds_bash_run",
            { name: "ds_bash_run", arguments: { command: "pnpm watch" } },
            { output: "task=202" },
        ),
        mkTool(
            "native-bg-killed",
            "tool_call -> ds_bash_run",
            { name: "ds_bash_run", arguments: { command: "pnpm build --watch" } },
            { output: "task=203" },
        ),
        mkTool("native-kill", "tool_call -> ds_task_manage", {
            name: "ds_task_manage",
            arguments: { action: "kill", taskId: 203 },
        }),
        mkTool(
            "native-wait",
            "tool_call -> devshell-harness.event_wait",
            {
                name: "event_wait",
                arguments: { events: [{ kind: "task", taskId: 202, on: "exit" }] },
            },
            { status: "running" },
        ),
    ];
    const res = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });
    deq(
        res.backgroundTasks.map((t) => [t.kind, t.id, t.label, t.status]),
        [
            ["task", "202", "pnpm watch", "running"],
            ["wait", "native-wait", "task 202 (exit)", "waiting"],
        ],
    );
});

test("extractThreadActivityFromItems tracks Codex MultiAgentV2 subagents, deduplicates send_input/interact, handles interrupt_agent, wait status, and sleep", () => {
    const items: StepItem[] = [
        mkTool("v2-spawn-1", "subagent.spawn_agent (review_daemon)", {
            agentThreadId: "sub-v2-1",
            agentPath: "/root/review_daemon",
            model: "gpt-5.4-mini",
        }),
        mkTool("v2-interact-1", "subagent.send_input (review_daemon)", {
            agent_thread_id: "sub-v2-1",
            agent_path: "/root/review_daemon",
        }),
        mkTool("v2-spawn-2", "subagent.spawn_agent", {
            receiverAgents: [
                { threadId: "sub-v2-2", agentPath: "/root/auditor", nickname: "auditor" },
            ],
        }),
        mkTool("v2-spawn-3", "subagent.spawn_agent (builder)", {
            receiverThreadIds: ["sub-v2-3"],
        }),
        mkTool("v2-spawn-4", "subagent.spawn_agent (flaky)", {
            receiverThreadIds: ["sub-v2-4"],
        }),
        mkTool("v2-interrupt", "subagent.interrupt_agent", {
            receiverThreadIds: ["sub-v2-2"],
        }),
        mkTool(
            "v2-wait",
            "subagent.wait",
            { receiverThreadIds: ["sub-v2-3", "sub-v2-4"] },
            { output: "sub-v2-3 (completed): Built ok\nsub-v2-4 (errored): Compile failed" },
        ),
        mkTool("v2-interact-extra", "subagent.interact", {
            agentThreadId: "sub-v2-1",
        }),
        mkTool(
            "codex-sleep",
            "sleep",
            { durationMs: 5000, reason: "Waiting for deploy" },
            { status: "running" },
        ),
    ];
    const res = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });
    deq(
        res.subagents.map((s) => [s.label, s.conversationId, s.status, s.detail]),
        [
            ["review_daemon", "sub-v2-1", "running", "gpt-5.4-mini"],
            ["auditor", "sub-v2-2", "done", "subagent.spawn_agent"],
            ["builder", "sub-v2-3", "done", "builder"],
            ["flaky", "sub-v2-4", "failed", "flaky"],
        ],
    );
    deq(
        res.backgroundTasks.map((t) => [t.kind, t.detail, t.label, t.status]),
        [["wait", "sleep", "Waiting for deploy", "waiting"]],
    );
});

test("extractThreadActivityFromItems handles Claude async Agent output detection, unquoted agentId, background Bash ID, CronDelete, SendMessage to, TaskStop, and task-notifications", () => {
    const mkNotice = (id: string, text: string): StepItem => ({
        id,
        seq: 1,
        threadId: "thr-1",
        turnId: "turn-1",
        createdAt: NOW,
        kind: "system_notice",
        level: "info",
        text,
    });
    const items: StepItem[] = [
        // Async Agent detected from output text + unquoted agentId, then completed via <task-notification>
        mkTool(
            "cl-sub-done",
            "Agent (Explore)",
            { subagent_type: "Explore", description: "Audit routes" },
            {
                output: "Async agent launched successfully.\nagentId: ag-101 (internal ID)\nThe agent is working in the background.",
            },
        ),
        // Async Agent failed via concise notice from StreamJson
        mkTool(
            "cl-sub-fail",
            "Task (general-purpose)",
            { subagent_type: "general-purpose", description: "Run migration" },
            { output: "Async agent launched.\nagentId: ag-102" },
        ),
        // Async Agent stopped via TaskStop
        mkTool(
            "cl-sub-stop",
            "Agent (Reviewer)",
            { subagent_type: "Reviewer", run_in_background: true },
            { output: '{"agentId":"ag-103"}' },
        ),
        // Async Agent linked via SendMessage input.to
        mkTool(
            "cl-sub-msg",
            "Agent (Helper)",
            { subagent_type: "Helper", run_in_background: true },
            { output: "started" },
        ),
        mkTool("cl-send-msg", "SendMessage", { to: "ag-104", message: "status?" }),
        // Background Bash tasks
        mkTool(
            "cl-bash-done",
            "Bash",
            { command: "pytest -q" },
            { output: "Command running in background with ID: b1f9a2. Output written to /tmp/log" },
        ),
        mkTool(
            "cl-bash-live",
            "Bash",
            { command: "npm run dev" },
            { output: "Command running in background with ID: b2c8d3." },
        ),
        mkTool(
            "cl-bash-stop",
            "Bash",
            { command: "tail -f app.log" },
            { output: "Command running in background with ID: 777." },
        ),
        // CronCreate + CronDelete
        mkTool(
            "cl-cron-del",
            "CronCreate",
            { cron: "*/5 * * * *", prompt: "Check staging" },
            { output: '{"id":"cron-del-1"}' },
        ),
        mkTool(
            "cl-cron-live",
            "CronCreate",
            { cron: "0 * * * *", prompt: "Hourly digest" },
            { output: '{"id":"cron-live-2"}' },
        ),
        mkTool("cl-cron-rm", "CronDelete", { id: "cron-del-1" }),
        mkTool("cl-stop-sub", "TaskStop", { task_id: "ag-103" }),
        mkTool("cl-stop-bash", "TaskStop", { task_id: 777 }),
        mkNotice(
            "n-1",
            "<task-notification><task-id>ag-101</task-id><status>completed</status><summary>Audited</summary></task-notification>",
        ),
        mkNotice("n-2", "Task ag-102 (failed): Exit code 1"),
        mkNotice(
            "n-3",
            "<task-notification><task-id>b1f9a2</task-id><status>completed</status></task-notification>",
        ),
    ];

    const res = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });

    deq(
        res.subagents.map((s) => [s.label, s.conversationId, s.status]),
        [
            ["Audit routes", "ag-101", "done"],
            ["Run migration", "ag-102", "failed"],
            ["Reviewer", "ag-103", "done"],
            ["Helper", "ag-104", "running"],
        ],
    );
    deq(
        res.backgroundTasks.map((t) => [t.kind, t.id, t.label, t.status]),
        [
            ["task", "b2c8d3", "npm run dev", "running"],
            ["schedule", "cron-live-2", "Hourly digest", "waiting"],
        ],
    );
});
