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
