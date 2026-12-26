import assert from "node:assert/strict";
import test from "node:test";
import {
    extractThreadActivityFromItems,
    type StepItem,
    type ToolCallStepItem,
    type TurnRecord,
} from "../src/index.js";

const eq: typeof assert.equal = assert.equal;

function mkTool(
    id: string,
    toolName: string,
    input: ToolCallStepItem["input"],
    extra: Partial<ToolCallStepItem> = {},
): ToolCallStepItem {
    return {
        id,
        seq: 1,
        threadId: "thr-1",
        turnId: "turn-1",
        createdAt: "2026-12-27T00:00:00.000Z",
        kind: "tool_call",
        callId: `call-${id}`,
        toolName,
        source: "builtin",
        status: "completed",
        input,
        ...extra,
    };
}

function mkTurn(id: string, state: TurnRecord["state"]): TurnRecord {
    return {
        id,
        threadId: "thr-1",
        state,
        inputText: "run",
        mode: "followUp",
        startedAt: "2026-12-27T00:00:00.000Z",
    };
}

test("extractThreadActivityFromItems does not leak foreground stdout mentioning background task phrases", () => {
    const items: StepItem[] = [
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
    ];

    const res = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });

    eq(res.backgroundTasks.length, 0);
    eq(res.totalToolCalls, 2);
});

test("extractThreadActivityFromItems drops non-daemon background commands when turn completes or newer turn starts, while keeping daemons", () => {
    const bgNotice = "Command is running as a background task\nTaskId: bg-42";
    const items: StepItem[] = [
        mkTool(
            "bg-cmd",
            "run_command",
            { CommandLine: "pnpm test", toolSummary: "Run test suite" },
            { turnId: "turn-1", output: bgNotice },
        ),
        mkTool(
            "daemon-cmd",
            "run_command",
            { CommandLine: "pnpm dev", IsDaemon: true, toolSummary: "Dev server" },
            { turnId: "turn-1", output: "Background task with task id: srv-1" },
        ),
    ];

    // Active launch turn -> both non-daemon and daemon are visible
    const active = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });
    eq(active.backgroundTasks.length, 2);
    eq(active.backgroundTasks[0]?.id, "bg-42");
    eq(active.backgroundTasks[1]?.id, "srv-1");

    // Completed launch turn -> non-daemon is NOT kept alive by detachedByOut; daemon stays
    const finished = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "completed")],
        threadRunState: "idle",
    });
    eq(finished.backgroundTasks.length, 1);
    eq(finished.backgroundTasks[0]?.id, "srv-1");

    // Newer turn started while turn-1 is still stale-running -> non-daemon dropped via hasNewerTurn
    const newerTurnItems: StepItem[] = [
        ...items,
        mkTool("later-tool", "read_file", { Path: "a.ts" }, { turnId: "turn-2" }),
    ];
    const newer = extractThreadActivityFromItems(newerTurnItems, {
        turns: [mkTurn("turn-1", "running"), mkTurn("turn-2", "running")],
        threadRunState: "running",
    });
    eq(newer.backgroundTasks.length, 1);
    eq(newer.backgroundTasks[0]?.id, "srv-1");
});

test("extractThreadActivityFromItems unwraps Codex dot-prefixed MCP tools and tracks subagent.close_agent receiverThreadIds", () => {
    const items: StepItem[] = [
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
        mkTool("codex-close", "subagent.close_agent", {
            receiverThreadIds: ["sub-thr-1"],
        }),
    ];

    const res = extractThreadActivityFromItems(items, {
        turns: [mkTurn("turn-1", "running")],
        threadRunState: "running",
    });

    eq(res.backgroundTasks.length, 2);
    eq(res.backgroundTasks[0]?.kind, "wait");
    eq(res.backgroundTasks[0]?.detail, "event_wait");
    eq(res.backgroundTasks[0]?.label, "task build-9 (exit)");
    eq(res.backgroundTasks[1]?.kind, "task");
    eq(res.backgroundTasks[1]?.id, "watch-1");

    eq(res.subagents.length, 2);
    const explorer = res.subagents.find((s) => s.label === "explorer");
    const builder = res.subagents.find((s) => s.label === "builder");
    eq(explorer?.conversationId, "sub-thr-1");
    eq(explorer?.status, "done");
    eq(builder?.conversationId, "sub-thr-2");
    eq(builder?.status, "running");
});
