import type { StepItem, ThreadPlanStep, TurnRecord } from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StepItemView, TurnProcessGroup } from "../src/components/chat/StepItemView.js";
import { groupTranscriptBlocks } from "../src/lib/format.js";

const T0 = "2026-12-26T06:00:00.000Z";
const T1 = "2026-12-26T06:01:05.000Z";

function makeTurn(overrides?: Partial<TurnRecord>): TurnRecord {
    return {
        id: "turn-1",
        threadId: "thr-1",
        state: "completed",
        inputText: "Fix tests",
        mode: "followUp",
        startedAt: T0,
        finishedAt: T1,
        ...overrides,
    };
}

describe("Codex / T3 Code Style Transcript & Streaming Call Output", () => {
    it("groups intermediate assistant commentary inside TurnProcessGroup while keeping the final assistant answer top-level", () => {
        const turn = makeTurn();
        const items: StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 1,
                text: "Investigate build failure",
                createdAt: T0,
            },
            {
                kind: "thinking",
                id: "th1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 2,
                text: "**Inspecting test runner**\nNeed to run vitest first and check imports.",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "tc1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 3,
                callId: "c1",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pnpm test" },
                status: "completed",
                output: "1 test failed",
                durationMs: 420,
                createdAt: T0,
            },
            {
                kind: "assistant_message",
                id: "a-mid",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 4,
                text: "Found the failing spec in `src/format.ts`; applying a fix now.",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "tc2",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 5,
                callId: "c2",
                toolName: "ds_file_edit",
                source: "bridge",
                input: {
                    path: "src/format.ts",
                    Target: "return oldVal;",
                    Replacement: "return newVal;",
                },
                status: "completed",
                durationMs: 30,
                createdAt: T0,
            },
            {
                kind: "assistant_message",
                id: "a-final",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 6,
                text: "All tests are now green!",
                createdAt: T1,
            },
        ];

        const blocks = groupTranscriptBlocks(items, [turn], false);
        expect(blocks).toHaveLength(3);
        expect(blocks[0].kind).toBe("item");
        expect(blocks[1].kind).toBe("work_group");
        expect(blocks[2].kind).toBe("item");

        if (blocks[1].kind === "work_group") {
            expect(blocks[1].items.map((i) => i.id)).toEqual(["th1", "tc1", "a-mid", "tc2"]);
        }
        if (blocks[2].kind === "item") {
            expect(blocks[2].item.id).toBe("a-final");
            expect(blocks[2].showTurnFooter).toBe(true);
        }

        // Render completed TurnProcessGroup: collapsed by default with "Worked for 1m 5s"
        const workBlock = blocks[1];
        if (workBlock.kind !== "work_group") {
            throw new Error("Expected work_group");
        }
        render(
            <TurnProcessGroup
                groupId={workBlock.id}
                items={workBlock.items}
                isLive={false}
                turn={turn}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );

        const group = screen.getByTestId("turn-work-group");
        expect(within(group).getByText("Worked for 1m 5s")).toBeInTheDocument();
        expect(within(group).queryByTestId("process-commentary")).not.toBeInTheDocument();

        // Expand TurnProcessGroup -> shows reasoning preview, activity summary, and inline commentary prose
        fireEvent.click(within(group).getByRole("button", { name: /Worked for 1m 5s/i }));
        expect(within(group).getByTestId("reasoning-preview-row")).toHaveTextContent(
            "Inspecting test runner",
        );
        expect(within(group).getByTestId("process-activity-summary")).toHaveTextContent(
            "Ran 1 command and edited 1 file",
        );
        expect(within(group).getByTestId("process-commentary")).toHaveTextContent(
            "Found the failing spec in src/format.ts; applying a fix now.",
        );
    });

    it("sub-groups consecutive commands, reads, and searches, and auto-expands the latest active command while live", () => {
        const liveTurn = makeTurn({ state: "running", finishedAt: undefined });
        const items: StepItem[] = [
            {
                kind: "tool_call",
                id: "r1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 1,
                callId: "c-r1",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "src/a.ts", StartLine: 1, EndLine: 40 },
                status: "completed",
                output: "export const a = 1;",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "r2",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 2,
                callId: "c-r2",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "src/b.ts" },
                status: "completed",
                output: "export const b = 2;",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "s1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 3,
                callId: "c-s1",
                toolName: "ds_file_grep",
                source: "bridge",
                input: { pattern: "TurnProcessGroup", path: "src" },
                status: "completed",
                output: "src/StepItemView.tsx:10",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "s2",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 4,
                callId: "c-s2",
                toolName: "ds_file_glob",
                source: "bridge",
                input: { glob: "**/*.tsx" },
                status: "completed",
                output: "src/App.tsx",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "cmd1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 5,
                callId: "c-cmd1",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "git status" },
                status: "completed",
                output: "On branch main",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "cmd2",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 6,
                callId: "c-cmd2",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pnpm --filter web test" },
                status: "running",
                output: "PASS test/App.test.tsx\nRunning next...",
                createdAt: T0,
            },
        ];

        render(
            <TurnProcessGroup
                groupId="grp-live"
                items={items}
                isLive
                turn={liveTurn}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );

        const group = screen.getByTestId("turn-work-group");
        // Live turn is auto-expanded and shows "Working · ..."
        expect(within(group).getByText(/Working/i)).toBeInTheDocument();

        // Consecutive sub-group labels
        expect(within(group).getByText("Read 2 files")).toBeInTheDocument();
        expect(within(group).getByText("Searched 2 times")).toBeInTheDocument();
        expect(within(group).getByText("Ran 2 commands")).toBeInTheDocument();

        // Latest active command sub-group + running command card are auto-expanded showing streaming output
        const shellCard = within(group).getByTestId("shell-tool-card");
        expect(within(shellCard).getByText("$")).toBeInTheDocument();
        expect(within(shellCard).getByTestId("tool-output-viewport")).toHaveTextContent(
            "PASS test/App.test.tsx",
        );

        // No loud "completed" badge on succeeded commands
        expect(within(group).queryByText("completed")).not.toBeInTheDocument();
    });

    it("renders shell Show more/less toggle for long commands, floating Scroll to bottom pill, and exit code on failure", () => {
        const longCmd = [
            "echo line1",
            "echo line2",
            "echo line3",
            "echo line4",
            "echo line5",
            "echo line6",
        ].join("\n");

        const item: StepItem = {
            kind: "tool_call",
            id: "cmd-long",
            threadId: "thr-1",
            turnId: "turn-1",
            seq: 1,
            callId: "c-long",
            toolName: "bash",
            source: "builtin",
            input: { command: longCmd },
            status: "failed",
            output: "stdout line 1\nstdout line 2\nstdout line 3",
            error: "Command failed",
            exitCode: 2,
            durationMs: 850,
            createdAt: T0,
        };

        render(
            <StepItemView
                item={item}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );

        const card = screen.getByTestId("shell-tool-card");
        // Command > 4 lines is initially collapsed with Show more toggle
        expect(card).toHaveTextContent("echo line4");
        expect(card).not.toHaveTextContent("echo line6");
        const showMoreBtn = within(card).getByRole("button", { name: /Show more/i });
        fireEvent.click(showMoreBtn);
        expect(card).toHaveTextContent("echo line6");
        expect(within(card).getByRole("button", { name: /Show less/i })).toBeInTheDocument();

        // Exit code + error rendered in rose error block
        expect(screen.getByText("exit 2")).toBeInTheDocument();
        expect(within(card).getByText("Exit code 2")).toBeInTheDocument();
        expect(within(card).getByText("Command failed")).toBeInTheDocument();

        // Simulate scrollable overflow and user scrolling up -> floating "Scroll to bottom" pill appears
        const viewport = within(card).getByTestId("tool-output-viewport");
        Object.defineProperty(viewport, "scrollHeight", { value: 600, configurable: true });
        Object.defineProperty(viewport, "clientHeight", { value: 280, configurable: true });
        Object.defineProperty(viewport, "scrollTop", {
            value: 40,
            writable: true,
            configurable: true,
        });
        fireEvent.scroll(viewport);

        const scrollPill = within(card).getByTestId("tool-output-scroll-pill");
        expect(scrollPill).toHaveTextContent("Scroll to bottom");
        fireEvent.click(scrollPill);
        expect(viewport.scrollTop).toBe(600);
        expect(within(card).queryByTestId("tool-output-scroll-pill")).not.toBeInTheDocument();
    });

    it("renders file-edit inline diff preview (red - / green + lines) and Raw parameters toggle", () => {
        const editItem: StepItem = {
            kind: "tool_call",
            id: "edit-1",
            threadId: "thr-1",
            turnId: "turn-1",
            seq: 1,
            callId: "c-edit",
            toolName: "edit_file",
            source: "builtin",
            input: {
                path: "src/Button.tsx",
                old_string: "const variant = 'old';",
                new_string: "const variant = 'new';\nconst size = 'sm';",
            },
            status: "completed",
            durationMs: 18,
            createdAt: T0,
        };

        render(
            <StepItemView
                item={editItem}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );

        const editEl = screen.getByTestId("file-edit-tool-item");
        expect(within(editEl).getByText("src/Button.tsx")).toBeInTheDocument();
        expect(within(editEl).getByText("+2")).toBeInTheDocument();
        expect(within(editEl).getByText("-1")).toBeInTheDocument();

        // Expand file edit item -> inline diff preview appears instead of raw JSON wall
        fireEvent.click(within(editEl).getByRole("button", { name: /src\/Button\.tsx/i }));
        const diffBox = within(editEl).getByTestId("file-edit-diff");
        expect(diffBox.querySelectorAll(".tool-diff-line--del")).toHaveLength(1);
        expect(diffBox.querySelectorAll(".tool-diff-line--add")).toHaveLength(2);
        expect(diffBox).toHaveTextContent("const variant = 'old';");
        expect(diffBox).toHaveTextContent("const size = 'sm';");

        // Raw parameters stays collapsed until toggled
        expect(within(editEl).queryByText(/"old_string"/i)).not.toBeInTheDocument();
        fireEvent.click(within(editEl).getByRole("button", { name: /Raw parameters/i }));
        expect(within(editEl).getByText(/"old_string"/i)).toBeInTheDocument();
    });

    it("renders Tasks x/y plan summary row with expandable step checklist and semantic event/channel tool renderers", () => {
        const planSteps: ThreadPlanStep[] = [
            { id: "p1", title: "Update client-runtime store", status: "done" },
            {
                id: "p2",
                title: "Build Codex transcript UI",
                status: "in_progress",
                detail: "in review",
            },
            { id: "p3", title: "Run verification suite", status: "pending" },
        ];
        const items: StepItem[] = [
            {
                kind: "tool_call",
                id: "ev-1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 1,
                callId: "c-ev",
                toolName: "ds_event_wait",
                source: "bridge",
                input: {
                    match: "any",
                    timeoutMs: 30000,
                    events: [{ kind: "task", taskId: "build-1", on: "exit" }],
                },
                status: "completed",
                output: "Matched task:build-1 exit",
                createdAt: T0,
            },
            {
                kind: "tool_call",
                id: "ch-1",
                threadId: "thr-1",
                turnId: "turn-1",
                seq: 2,
                callId: "c-ch",
                toolName: "ds_channel_send",
                source: "bridge",
                input: {
                    channelId: "ops-telegram",
                    text: "Build finished cleanly!",
                },
                status: "completed",
                output: "ok",
                createdAt: T0,
            },
        ];

        render(
            <TurnProcessGroup
                groupId="grp-plan"
                items={items}
                isLive
                planSteps={planSteps}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );

        const tasksRow = screen.getByTestId("process-tasks-row");
        expect(within(tasksRow).getByText("Tasks 1/3")).toBeInTheDocument();
        // Auto-expanded because one step is in_progress
        const taskList = within(tasksRow).getByTestId("process-tasks-list");
        expect(taskList).toHaveTextContent("Update client-runtime store");
        expect(taskList).toHaveTextContent("Build Codex transcript UI");
        expect(taskList).toHaveTextContent("in review");
        expect(taskList).toHaveTextContent("Run verification suite");

        // Semantic sub-groups for event_wait and channel_send
        expect(screen.getByText("Waited for 1 event")).toBeInTheDocument();
        expect(screen.getByText("Sent 1 message")).toBeInTheDocument();
    });
});
