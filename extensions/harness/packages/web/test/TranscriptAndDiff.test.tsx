import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS, type ThreadPlanStep } from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ChatView } from "../src/components/chat/ChatView.js";
import { MarkdownView, parseWorkspaceFileRef } from "../src/components/chat/MarkdownView.js";
import {
    StepItemView,
    TurnProcessGroup,
    TurnWorkGroup,
} from "../src/components/chat/StepItemView.js";
import { ThreadDetailsCard } from "../src/components/inspector/ThreadDetailsCard.js";
import { WorkspaceSheet } from "../src/components/inspector/WorkspaceSheet.js";
import { resolveHarnessEndpoints } from "../src/lib/endpoint.js";
import {
    formatReasoningEffortLabel,
    groupTranscriptBlocks,
    parseUnifiedPatch,
} from "../src/lib/format.js";
import * as T from "./WebTestSupport.js";

const T0 = "2026-12-26T06:00:00.000Z";
const T1 = "2026-12-26T06:01:05.000Z";
const STEP_CB = { onJumpToPath: vi.fn(), onOpenDiffTab: vi.fn() };
const mkHandoffNotice = (
    id: string,
    threadId: string,
    seq: number,
    text: string,
    sourceSeq: number,
) => ({
    kind: "system_notice" as const,
    id,
    threadId,
    seq,
    level: "info" as const,
    text,
    handoff: {
        reason: "cache_expired" as const,
        fromDriverInstanceId: "agy-acp",
        fromDriverKind: "acp" as const,
        fromModel: "gemini-4-neon",
        toDriverInstanceId: "agy-acp",
        toDriverKind: "acp" as const,
        toModel: "gemini-4-neon",
        sourceSeq,
    },
    createdAt: T0,
});

describe("Codex / T3 Code Style Transcript & Streaming Tool Output", () => {
    it("groups intermediate commentary in TurnProcessGroup while keeping the final answer top-level", () => {
        const turn = T.makeTurn({ startedAt: T0, finishedAt: T1 });
        const items = [
            T.msgStep("user_message", "u1", "Investigate build failure", 1, T0),
            T.msgStep("thinking", "th1", "**Inspecting test runner**\nNeed to run vitest.", 2, T0),
            T.toolStep(
                "tc1",
                "ds_bash_run",
                { command: "pnpm test" },
                { seq: 3, output: "1 failed", durationMs: 420, createdAt: T0 },
            ),
            T.msgStep(
                "assistant_message",
                "a-mid",
                "Found failing spec in `src/format.ts`; fixing.",
                4,
                T0,
            ),
            T.toolStep(
                "tc2",
                "ds_file_edit",
                { path: "src/format.ts", Target: "old", Replacement: "new" },
                { seq: 5, durationMs: 30, createdAt: T0 },
            ),
            T.msgStep("assistant_message", "a-final", "All tests are now green!", 6, T1),
        ];
        const blocks = groupTranscriptBlocks(items, [turn], false);
        expect(blocks.map((b) => b.kind)).toEqual(["item", "work_group", "item"]);
        if (blocks[1].kind !== "work_group" || blocks[2].kind !== "item")
            throw new Error("Unexpected");
        expect(blocks[1].items.map((i) => i.id)).toEqual(["th1", "tc1", "a-mid", "tc2"]);
        expect(blocks[2].item.id).toBe("a-final");
        expect(blocks[2].showTurnFooter).toBe(true);

        render(
            <TurnProcessGroup
                {...STEP_CB}
                groupId={blocks[1].id}
                items={blocks[1].items}
                isLive={false}
                turn={turn}
            />,
        );
        const grp = T.byId("turn-work-group");
        T.hasTexts(grp, "Worked for 1m 5s");
        T.noId("process-commentary", grp);
        T.clickBtn(/Worked for 1m 5s/i, grp);
        T.idHas("reasoning-preview-row", "Inspecting test runner", grp);
        T.idHas("process-activity-summary", "Ran 1 command and edited 1 file", grp);
        T.idHas("process-commentary", "Found failing spec in src/format.ts; fixing.", grp);
    });

    it("keeps the final assistant_message top-level with showTurnFooter when diff_summary follows after turn completion", () => {
        const turn = T.makeTurn({
            startedAt: T0,
            finishedAt: T1,
            tokenUsage: { inputTokens: 1200, outputTokens: 320, cachedTokens: 600 },
        });
        const diffItem = {
            kind: "diff_summary" as const,
            id: "diff-after-turn",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 6,
            files: [{ path: "src/lib/format.ts", additions: 1, deletions: 2, patch: "" }],
            createdAt: T1,
        };

        // 1) Standard daemon ordering: [user_message, thinking, tool_call, assistant_message, diff_summary]
        const baseItems = [
            T.msgStep("user_message", "u1", "Fix transcript grouping", 1, T0),
            T.msgStep("thinking", "th1", "Checking format.ts", 2, T0),
            T.toolStep(
                "tc1",
                "ds_file_edit",
                { path: "src/lib/format.ts", Target: "old", Replacement: "new" },
                { seq: 3, durationMs: 40, createdAt: T0 },
            ),
            T.msgStep("assistant_message", "a-final", "Fixed the workgroup grouping.", 4, T1),
            { ...diffItem, seq: 5 },
        ];
        const baseBlocks = groupTranscriptBlocks(baseItems, [turn], false);
        expect(baseBlocks.map((b) => b.kind)).toEqual(["item", "work_group", "item", "item"]);
        if (
            baseBlocks[1]!.kind !== "work_group" ||
            baseBlocks[2]!.kind !== "item" ||
            baseBlocks[3]!.kind !== "item"
        ) {
            throw new Error("Unexpected block shape");
        }
        expect(baseBlocks[1]!.items.map((i) => i.id)).toEqual(["th1", "tc1"]);
        expect(baseBlocks[2]!.item.id).toBe("a-final");
        expect(baseBlocks[2]!.showTurnFooter).toBe(true);
        expect(baseBlocks[3]!.item.id).toBe("diff-after-turn");
        expect(baseBlocks[3]!.showTurnFooter).toBe(false);

        // 2) With ui_render before final assistant_message:
        //    [user_message, thinking, tool_call, ui_render, assistant_message, diff_summary]
        const uiRenderItem = {
            kind: "ui_render" as const,
            id: "ui-1",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 4,
            spec: { type: "text" as const, text: "Summary widget" },
            plainText: "Summary widget",
            createdAt: T1,
        };
        const uiItems = [
            baseItems[0]!,
            baseItems[1]!,
            baseItems[2]!,
            uiRenderItem,
            T.msgStep("assistant_message", "a-final-ui", "Final answer after widget.", 5, T1),
            { ...diffItem, id: "diff-after-ui", seq: 6 },
        ];
        const uiBlocks = groupTranscriptBlocks(uiItems, [turn], false);
        expect(uiBlocks.map((b) => b.kind)).toEqual(["item", "work_group", "item", "item", "item"]);
        if (
            uiBlocks[1]!.kind !== "work_group" ||
            uiBlocks[2]!.kind !== "item" ||
            uiBlocks[3]!.kind !== "item" ||
            uiBlocks[4]!.kind !== "item"
        ) {
            throw new Error("Unexpected block shape with ui_render");
        }
        expect(uiBlocks[1]!.items.map((i) => i.id)).toEqual(["th1", "tc1"]);
        expect(uiBlocks[2]!.item.id).toBe("ui-1");
        expect(uiBlocks[3]!.item.id).toBe("a-final-ui");
        expect(uiBlocks[3]!.showTurnFooter).toBe(true);
        expect(uiBlocks[4]!.item.id).toBe("diff-after-ui");

        // 3) Verify rendered ChatView places final assistant_message (with turn telemetry)
        //    outside turn-work-group and renders diff_summary card after it
        const { container } = render(
            <ChatView
                {...T.makeChatViewProps({
                    activeThread: T.makeThread({ id: "t-main", runState: "idle" }),
                    threadDetail: T.makeThreadDetail({
                        seq: 5,
                        turns: [turn],
                        items: baseItems,
                    }),
                })}
            />,
        );
        const workGroup = T.byId("turn-work-group");
        expect(workGroup).not.toHaveTextContent("Fixed the workgroup grouping.");
        const asstEl = container.querySelector('[data-item-id="a-final"]');
        const diffEl = container.querySelector('[data-item-id="diff-after-turn"]');
        expect(asstEl).not.toBeNull();
        expect(diffEl).not.toBeNull();
        expect(workGroup.contains(asstEl)).toBe(false);
        expect(within(asstEl as HTMLElement).getByTestId("turn-telemetry")).toBeInTheDocument();
        expect(diffEl).toHaveTextContent("1 file changed");
        expect(
            asstEl!.compareDocumentPosition(diffEl!) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
    });

    it("sub-groups consecutive reads/searches/commands and defaults tool calls to compact 1-line rows until clicked", () => {
        const items = [
            T.toolStep(
                "r1",
                "ds_file_read",
                { path: "src/a.ts", StartLine: 1, EndLine: 40 },
                { seq: 1, output: "a" },
            ),
            T.toolStep("r2", "ds_file_read", { path: "src/b.ts" }, { seq: 2, output: "b" }),
            T.toolStep(
                "s1",
                "ds_file_grep",
                { pattern: "TurnProcessGroup", path: "src" },
                { seq: 3, output: "hit" },
            ),
            T.toolStep(
                "s2",
                "ds_file_glob",
                { glob: "**/*.tsx" },
                { seq: 4, output: "src/App.tsx" },
            ),
            T.toolStep(
                "c1",
                "ds_bash_run",
                { command: "git status" },
                { seq: 5, output: "On branch main" },
            ),
            T.toolStep(
                "c2",
                "ds_bash_run",
                { command: "pnpm --filter web test" },
                { seq: 6, status: "running", output: "PASS test/App.test.tsx\nRunning..." },
            ),
        ];
        render(
            <TurnProcessGroup
                {...STEP_CB}
                groupId="grp-live"
                items={items}
                isLive
                turn={T.makeTurn({ state: "running", finishedAt: undefined })}
            />,
        );
        const grp = T.byId("turn-work-group");
        T.hasTexts(grp, /Working/i, "Read 2 files", "Searched 2 times", "Ran 2 commands");
        // Compact 1-line summary: running shell command row is visible, but details card is collapsed by default
        T.noId("shell-tool-card", grp);
        T.hasTexts(grp, "pnpm --filter web test", "Running");
        expect(within(grp).queryByText("completed")).not.toBeInTheDocument();
        // Clicking the 1-line row expands the shell card and output viewport
        T.clickBtn(/pnpm --filter web test/i, grp);
        const shellCard = T.byId("shell-tool-card", grp);
        T.hasTexts(shellCard, "$");
        expect(T.byId("tool-output-viewport", shellCard)).toHaveTextContent(
            "PASS test/App.test.tsx",
        );
    });

    it("keeps single-item tool rows collapsed when expanding a process group and expands on click or search highlight", () => {
        const items = [
            T.toolStep(
                "single-cmd",
                "ds_bash_run",
                { command: "echo hello" },
                { seq: 1, output: "hello", durationMs: 25 },
            ),
        ];
        const { rerender } = render(
            <TurnProcessGroup {...STEP_CB} groupId="grp-single" items={items} isLive={false} />,
        );
        const grp = T.byId("turn-work-group");
        T.clickBtn(/Worked for/i, grp);
        // Subgroup toggle inside process group
        T.clickBtn(/Ran 1 command/i, T.byId("tool-subgroup-shell", grp));
        T.noId("shell-tool-card", grp);
        T.clickBtn(/echo hello/i, grp);
        expect(T.byId("tool-output-viewport", grp)).toHaveTextContent("hello");

        rerender(
            <TurnProcessGroup
                {...STEP_CB}
                groupId="grp-single"
                items={[
                    T.toolStep(
                        "hl-cmd",
                        "ds_bash_run",
                        { command: "echo matched" },
                        { seq: 2, output: "matched-output", durationMs: 12 },
                    ),
                ]}
                isLive={false}
                forceExpanded
                highlightedItemId="hl-cmd"
            />,
        );
        expect(T.byId("tool-output-viewport", grp)).toHaveTextContent("matched-output");
    });

    it("auto-collapses overly long user and historical assistant messages with toggle, while keeping latest/streaming/highlighted expanded", () => {
        const longUserText = Array.from({ length: 18 }, (_, i) => `User line ${i + 1}`).join("\n");
        const { unmount } = render(
            <StepItemView
                {...STEP_CB}
                item={T.msgStep("user_message", "u-long", longUserText, 1, T0)}
            />,
        );
        const userToggle = T.byId("message-collapse-toggle");
        expect(userToggle).toHaveTextContent("Show more");
        expect(userToggle).toHaveAttribute("aria-expanded", "false");
        expect(document.querySelector(".step-msg-collapsible--collapsed")).not.toBeNull();
        T.click(userToggle);
        expect(userToggle).toHaveTextContent("Show less");
        expect(userToggle).toHaveAttribute("aria-expanded", "true");
        expect(document.querySelector(".step-msg-collapsible--collapsed")).toBeNull();
        unmount();

        const longAssistantText = Array.from(
            { length: 45 },
            (_, i) => `Assistant paragraph line ${i + 1} with extra detail.`,
        ).join("\n");
        const { rerender } = render(
            <StepItemView
                {...STEP_CB}
                item={T.msgStep("assistant_message", "a-long", longAssistantText, 2, T1)}
            />,
        );
        const asstToggle = T.byId("message-collapse-toggle");
        expect(asstToggle).toHaveTextContent("Show full response");
        expect(asstToggle).toHaveAttribute("aria-expanded", "false");
        T.click(asstToggle);
        expect(asstToggle).toHaveTextContent("Collapse");
        expect(asstToggle).toHaveAttribute("aria-expanded", "true");

        // Latest assistant message or streaming message does not collapse
        rerender(
            <StepItemView
                {...STEP_CB}
                isLatestAssistant
                item={T.msgStep("assistant_message", "a-long-latest", longAssistantText, 3, T1)}
            />,
        );
        T.noId("message-collapse-toggle");

        rerender(
            <StepItemView
                {...STEP_CB}
                item={{
                    ...T.msgStep("assistant_message", "a-long-stream", longAssistantText, 4, T1),
                    streaming: true,
                }}
            />,
        );
        T.noId("message-collapse-toggle");

        // Highlighted historical assistant message is not collapsed
        rerender(
            <StepItemView
                {...STEP_CB}
                highlighted
                item={T.msgStep("assistant_message", "a-long-hl", longAssistantText, 5, T1)}
            />,
        );
        expect(document.querySelector(".step-msg-collapsible--collapsed")).toBeNull();
    });

    it("renders shell Show more/less toggle and exit code on failure", () => {
        const longCmd = Array.from({ length: 6 }, (_, i) => `echo line${i + 1}`).join("\n");
        render(
            <StepItemView
                {...STEP_CB}
                item={T.toolStep(
                    "cmd-long",
                    "bash",
                    { command: longCmd },
                    {
                        source: "builtin",
                        status: "failed",
                        output: "stdout 1\nstdout 2",
                        error: "Command failed",
                        exitCode: 2,
                        durationMs: 850,
                    },
                )}
            />,
        );
        const card = T.byId("shell-tool-card");
        expect(card).toHaveTextContent("echo line4");
        expect(card).not.toHaveTextContent("echo line6");
        T.clickBtn(/Show more/i, card);
        expect(card).toHaveTextContent("echo line6");
        expect(within(card).getByRole("button", { name: /Show less/i })).toBeInTheDocument();
        T.hasTexts(undefined, "exit 2");
        T.hasTexts(card, "Exit code 2", "Command failed");
    });

    it("renders file-edit inline diff preview, Raw parameters toggle, Tasks x/y checklist, and event/channel sub-groups", () => {
        const { unmount } = render(
            <StepItemView
                {...STEP_CB}
                item={T.toolStep(
                    "edit-1",
                    "edit_file",
                    {
                        path: "src/Button.tsx",
                        old_string: "const variant = 'old';",
                        new_string: "const variant = 'new';\nconst size = 'sm';",
                    },
                    { source: "builtin", durationMs: 18 },
                )}
            />,
        );
        const editEl = T.byId("file-edit-tool-item");
        T.hasTexts(editEl, "src/Button.tsx", "+2", "-1");
        T.clickBtn(/src\/Button\.tsx/i, editEl);
        const diffBox = T.byId("file-edit-diff", editEl);
        expect(diffBox.querySelectorAll(".tool-diff-line--del")).toHaveLength(1);
        expect(diffBox.querySelectorAll(".tool-diff-line--add")).toHaveLength(2);
        expect(diffBox).toHaveTextContent("const size = 'sm';");
        expect(within(editEl).queryByText(/"old_string"/i)).not.toBeInTheDocument();
        T.clickBtn(/Raw parameters/i, editEl);
        T.hasTexts(editEl, /"old_string"/i);
        unmount();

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
        render(
            <TurnProcessGroup
                {...STEP_CB}
                groupId="grp-plan"
                isLive
                planSteps={planSteps}
                items={[
                    T.toolStep(
                        "ev-1",
                        "ds_event_wait",
                        {
                            match: "any",
                            timeoutMs: 30000,
                            events: [{ kind: "task", taskId: "build-1", on: "exit" }],
                        },
                        { seq: 1, output: "Matched" },
                    ),
                    T.toolStep(
                        "ch-1",
                        "channel",
                        { action: "send", channelId: "ops-telegram", text: "Build finished!" },
                        { seq: 2, output: "ok" },
                    ),
                ]}
            />,
        );
        const tasksRow = T.byId("process-tasks-row");
        T.hasTexts(tasksRow, "Tasks 1/3");
        const list = T.byId("process-tasks-list", tasksRow);
        for (const t of [
            "Update client-runtime store",
            "Build Codex transcript UI",
            "in review",
            "Run verification suite",
        ]) {
            expect(list).toHaveTextContent(t);
        }
        T.hasTexts(undefined, "Waited for 1 event", "Sent 1 message");
    });
});

describe("WorkspaceSheet Diff/Files, TerminalDrawer, BranchToolbar & ThreadDetailsCard", () => {
    it("drives 3-surface spatial architecture: ThreadDetailsCard, TerminalDrawer, and WorkspaceSheet (Diff Unified/Split, comments & Files)", async () => {
        const { socket } = T.renderHarnessApp({ useDiffSummaryFallback: true });
        expect(
            parseUnifiedPatch("@@ -10,2 +10,2 @@\n-old\n+new\n\\ No newline at end of file").some(
                (l) => l.kind === "meta",
            ),
        ).toBe(true);
        const cardEl = await screen.findByTestId("thread-details-card");
        T.hasTexts(cardEl, "Subagents", /18k \/ 200k/);
        expect(screen.getByText("feat/harness-web")).toBeInTheDocument();
        T.noId("workspace-sheet");

        T.clickBtn("Toggle terminal drawer");
        const term = await screen.findByTestId("terminal-drawer");
        const cmdInput = within(term).getByLabelText("Terminal command");
        T.typeIn(cmdInput, "pnpm test");
        fireEvent.submit(cmdInput.closest("form") as HTMLFormElement);
        await waitFor(() => T.hasTexts(term, /All 12 tests passed/i, "exit 0"));

        T.clickBtn("Toggle workspace sheet");
        const sheet = await screen.findByTestId("workspace-sheet");
        expect(T.byId("sheet-open-panel", sheet)).toBeInTheDocument();
        T.clickBtn(/Diff/i, sheet);
        expect(await within(sheet).findByTestId("diff-panel")).toBeInTheDocument();
        T.clickBtn("Comment on deleted line 11", sheet);
        const cbox = T.byId("diff-comment-box", sheet);
        T.fillLabel("Diff review comment", "Keep legacy fallback check here.", cbox);
        T.clickBtn("Save", cbox);
        socket.has({
            type: "diff.add_comment",
            threadId: "t-main",
            filePath: "src/App.tsx",
            line: 11,
            body: "Keep legacy fallback check here.",
            sendToAgent: false,
        });
        T.clickBtn("Resolve", sheet);
        socket.has({
            type: "diff.resolve_comment",
            threadId: "t-main",
            commentId: "cmt-1",
            resolved: true,
        });
        T.clickBtn("Split", sheet);
        expect(T.byId("diff-split-view", sheet)).toBeInTheDocument();

        T.clickBtn("Open new panel tab", sheet);
        T.clickBtn(/Files/i, sheet);
        await waitFor(() =>
            expect(
                within(sheet).getByRole("option", { name: "src/lib/syntax.ts" }),
            ).toBeInTheDocument(),
        );
        T.clickRole("option", "src/App.tsx", sheet);
        await waitFor(() =>
            expect(T.byId("sheet-file-viewer", sheet)).toHaveTextContent("DevShell Harness"),
        );
    });

    it("switches git branches via BranchToolbar and enforces Refresh Quota cooldown in ThreadDetailsCard", async () => {
        const { socket } = T.renderHarnessApp({
            vcsStatus: {
                isGitRepo: true,
                currentBranch: "feat/harness-web",
                branches: [
                    { name: "feat/harness-web", current: true },
                    { name: "main", current: false },
                ],
            },
            driverUsageLimits: {
                checkedAt: new Date().toISOString(),
                nextAllowedAt: new Date(Date.now() + 90_000).toISOString(),
                source: "active_probe",
                windows: [
                    {
                        id: "win-5h",
                        kind: "session",
                        label: "5h window",
                        usedPercent: 38,
                        remainingPercent: 62,
                    },
                ],
            },
        });
        await waitFor(() =>
            expect(screen.getAllByTestId("branch-picker-trigger").length).toBeGreaterThanOrEqual(1),
        );
        const details = await screen.findByTestId("thread-details-card");
        T.clickId("details-quota-toggle-btn", details);
        const quota = T.byId("details-quota-block", details);
        T.hasTexts(quota, "5h window", "62% left");
        const refreshBtn = within(quota).getByRole("button", { name: "Refresh Quota" });
        expect(refreshBtn).toBeDisabled();
        expect(refreshBtn.textContent).toMatch(/1m/i);
        T.clickId("branch-picker-trigger");
        T.clickRole("option", /main/i, T.byId("branch-picker-popover"));
        await socket.wait({
            type: "vcs.switch_branch",
            threadId: "t-main",
            branch: "main",
            create: false,
        });
    });

    it("renders ThreadDetailsCard Context meter, Progressive breakdown labels, and non-git / unknown context window fallbacks", () => {
        const onCompact = vi.fn();
        const base = T.makeThreadDetailsProps({
            activeThread: T.makeThread({
                id: "t-ctx",
                contextWindow: 100_000,
                latestInputTokens: 70_000,
                latestCachedTokens: 12_000,
                latestOutputTokens: 3_000,
                totalTokens: 85_000,
            }),
            autoCompactThresholdPct: 75,
            onCompactContext: onCompact,
            toolSurfaceStats: {
                directCount: 3,
                searchableCount: 24,
                exposureMode: "deferred-proxy",
                devshellEnabled: true,
            },
        });
        const { rerender, unmount } = render(<ThreadDetailsCard {...base} />);
        const card = T.byId("thread-details-card");
        const meter = T.byId("details-context-meter", card);
        expect(meter).toHaveTextContent("70k / 100k");
        expect(meter).toHaveTextContent("Cache hit 17% · 12k");
        expect(meter.getAttribute("title")).toContain(
            "Tools: 3 direct · 24 searchable (deferred-proxy) · DevShell on",
        );
        expect(card.querySelector<HTMLElement>(".details-context-tick")?.style.left).toBe("75%");
        // Compact context is a deliberate action and must NOT be exposed on Layer 1
        expect(
            within(card).queryByRole("button", { name: "Compact context" }),
        ).not.toBeInTheDocument();
        T.clickBtn("Toggle context breakdown");
        const bd = T.byId("details-context-breakdown");
        T.hasTexts(bd, "Progressive (proxy)");
        expect(within(bd).queryByText(/deferred-proxy/i)).not.toBeInTheDocument();
        T.clickBtn("Compact Context", bd);
        expect(onCompact).toHaveBeenCalledTimes(1);
        T.clickBtn("Toggle context breakdown");
        rerender(
            <ThreadDetailsCard
                {...base}
                toolSurfaceStats={{
                    directCount: 8,
                    searchableCount: 42,
                    exposureMode: "deferred",
                    devshellEnabled: true,
                }}
            />,
        );
        T.hasTexts(T.byId("details-context-breakdown"), "Progressive (list)");
        unmount();

        render(
            <ThreadDetailsCard
                {...T.makeThreadDetailsProps({
                    activeThread: T.makeThread({
                        id: "t-nogit",
                        driverKind: "claude",
                        contextWindow: undefined,
                        totalTokens: 1200,
                        target: { instance: "local", path: "/tmp/scratch" },
                    }),
                })}
            />,
        );
        const noGit = T.byId("thread-details-card");
        expect(within(noGit).queryByText("main")).not.toBeInTheDocument();
        T.idHas("details-context-meter", "1.2k tok", noGit);
        expect(T.byId("details-context-meter", noGit)).not.toHaveTextContent("200k");
    });

    it("renders native invoke_subagent and running event_wait activity in ThreadDetailsCard and WorkspaceSheet", () => {
        const onOpenSubagentsSheet = vi.fn();
        const items = [
            T.toolStep(
                "sub-done",
                "invoke_subagent",
                { Role: "Test Runner", TypeName: "self" },
                {
                    seq: 1,
                    status: "completed",
                    output: '{"conversationId":"conv-done-9999"}',
                },
            ),
            T.msgStep("user_message", "u-reply", "Result from sender=conv-done-9999", 2, T0),
            T.toolStep(
                "sub-wait",
                "invoke_subagent",
                { Role: "Codebase Researcher", TypeName: "research" },
                {
                    seq: 3,
                    status: "completed",
                    output: '{"conversationId":"conv-wait-12345678"}',
                },
            ),
            T.toolStep(
                "ev-run",
                "ds_event_wait",
                { events: [{ kind: "task", taskId: "build-1", on: "exit" }] },
                { seq: 4, status: "running" },
            ),
        ];

        const { unmount } = render(
            <ThreadDetailsCard
                {...T.makeThreadDetailsProps({
                    activeThread: T.makeThread({ id: "t-native-sub", runState: "running" }),
                    items: [
                        ...items,
                        // Foreground read_file must NOT appear in Background Tasks
                        T.toolStep(
                            "fg-read",
                            "read_file",
                            { Path: "README.md" },
                            { seq: 5, status: "running" },
                        ),
                        // Claude & Codex subagents
                        T.toolStep(
                            "claude-sub",
                            "Agent (Explore)",
                            { description: "Claude Explorer" },
                            { seq: 6, status: "running" },
                        ),
                        T.toolStep(
                            "codex-sub",
                            "subagent.spawn_agent (worker)",
                            { name: "Codex Worker" },
                            { seq: 7, status: "completed" },
                        ),
                    ],
                    onOpenSubagentsSheet,
                })}
            />,
        );
        const card = T.byId("thread-details-card");
        const waits = T.byId("details-active-waits", card);
        expect(waits).toHaveTextContent("task build-1 (exit)");
        expect(waits).not.toHaveTextContent("README.md");
        const nativeBox = T.byId("details-native-subagents", card);
        T.hasTexts(
            nativeBox,
            "Codebase Researcher",
            "Claude Explorer",
            "Codex Worker",
            "Test Runner",
            "Done",
        );
        expect(within(nativeBox).getAllByText("Running").length).toBe(3);
        T.clickBtn(/Codebase Researcher/i, nativeBox);
        expect(onOpenSubagentsSheet).toHaveBeenCalledTimes(1);
        unmount();

        const subThread = T.makeThread({ id: "t-native-sub" });
        const { rerender } = render(
            <WorkspaceSheet
                {...T.makeWorkspaceSheetProps({
                    activeThread: subThread,
                    allThreads: [subThread],
                    activeItems: items,
                })}
            />,
        );
        const subBtn = screen.getByRole("button", { name: /Subagents/i });
        expect(subBtn.className).not.toContain("sheet-launcher-item--muted");

        const runningSubThread = T.makeThread({ id: "t-native-sub", runState: "running" });
        rerender(
            <WorkspaceSheet
                {...T.makeWorkspaceSheetProps({
                    tabs: [{ id: "tab-sub", kind: "subagents" }],
                    activeTabId: "tab-sub",
                    activeThread: runningSubThread,
                    allThreads: [runningSubThread],
                    activeItems: items,
                })}
            />,
        );
        const sheetNative = T.byId("sheet-native-subagents");
        T.hasTexts(
            sheetNative,
            "Native Subagents (2)",
            "Codebase Researcher",
            "conv-wai",
            "Running",
        );
    });

    it("covers Markdown file-links/streaming safety, ANSI CR/256-color, failed tool auto-expand, and formatting helpers", () => {
        expect(formatReasoningEffortLabel("max")).toBe("Max");
        expect(
            resolveHarnessEndpoints("https://proxy.example.com/devshell/harness/").terminalUrl,
        ).toBe("wss://proxy.example.com/devshell/harness/terminal");
        const openedFiles: Array<{ path: string; line?: number }> = [];
        const ranCommands: string[] = [];
        const md =
            "See [syntax helper](src/lib/syntax.ts#L42), [factors.py](file:///home/aromatic/proj/factors.py#L857-L866), and **`src/App.tsx`**.\n\n```bash\necho safe\n```\n\n```bash\necho trailing \\\n```";
        expect(parseWorkspaceFileRef("file:///home/user/my%20proj/a.py#L10-L20")).toEqual({
            path: "/home/user/my proj/a.py",
            line: 10,
        });
        expect(parseWorkspaceFileRef("file:///C:/Users/dev/app.ts:15")).toEqual({
            path: "C:/Users/dev/app.ts",
            line: 15,
        });
        const { rerender } = render(
            <MarkdownView
                text={md}
                streaming
                onOpenFile={(p, l) => openedFiles.push({ path: p, line: l })}
                onRunCommand={(c) => ranCommands.push(c)}
            />,
        );
        T.clickBtn(/syntax helper/i);
        expect(openedFiles).toContainEqual({ path: "src/lib/syntax.ts", line: 42 });
        const factorsBtn = screen.getByRole("button", { name: "factors.py" });
        expect(factorsBtn).toHaveClass("md-file-chip");
        expect(factorsBtn.getAttribute("title")).toContain("857");
        T.click(factorsBtn);
        expect(openedFiles).toContainEqual({
            path: "/home/aromatic/proj/factors.py",
            line: 857,
        });
        expect(
            screen.getByRole("button", { name: "src/App.tsx" }).closest("strong"),
        ).not.toBeNull();
        for (const btn of screen.getAllByRole("button", { name: "Run in terminal" }))
            expect(btn).toBeDisabled();
        rerender(
            <MarkdownView text={md} streaming={false} onRunCommand={(c) => ranCommands.push(c)} />,
        );
        const btns = screen.getAllByRole("button", { name: "Run in terminal" });
        expect(btns[0]).not.toBeDisabled();
        expect(btns[1]).toBeDisabled();
        T.click(btns[0]);
        expect(ranCommands).toEqual(["echo safe"]);

        const richMd =
            "**中文（测试）**和*斜体*，~~删除~~\n\n- [x] Done task\n- [ ] Open task\n\n" +
            "[xss](javascript:alert(1)) ![bad](data:image/svg+xml;base64,PHN2Zz4=)\n\n" +
            "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\n" +
            "```ts\n/* multi\nline */\nfunction greet() { return 42; }\n```\n\n" +
            "```mermaid\nflowchart LR\nA --> B\n```";
        const rich = render(<MarkdownView text={richMd} />);
        expect(rich.container.querySelector("strong")).toHaveTextContent("中文（测试）");
        expect(rich.container.querySelector("em")).toHaveTextContent("斜体");
        expect(rich.container.querySelector("del")).toHaveTextContent("删除");
        expect(rich.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
        expect(rich.container.querySelector("ul.md-task-list")).not.toBeNull();
        expect(rich.container.querySelectorAll("li.md-task-item")).toHaveLength(2);
        expect(rich.container.querySelector('a[href^="javascript:"]')).toBeNull();
        expect(rich.container.querySelector("img")).toBeNull();
        expect(rich.container.querySelector(".md-table-wrap table.md-table")).not.toBeNull();
        expect(rich.container.querySelectorAll("td.md-td--num")).toHaveLength(2);
        // Multiline hljs comment spans both lines with .tok-com and function with .tok-fn
        const commentSpans = rich.container.querySelectorAll(".tok-com");
        expect(commentSpans.length).toBeGreaterThanOrEqual(2);
        expect(rich.container.querySelector(".tok-fn")).toHaveTextContent("greet");
        // Mermaid renders as a clean raw/copy code block without fake arrow nodes
        expect(rich.container.querySelector(".md-mermaid-edge-row")).toBeNull();
        expect(rich.container).toHaveTextContent("flowchart LR");
        rich.unmount();

        // Loose GFM task lists & bold/code numeric table cells
        const looseAndTableMd =
            "- [x] Done\n\n- [ ] Todo\n\n" +
            "| Metric | Value | Latency |\n| --- | --- | --- |\n" +
            "| **Total** | **138.4607** | `42ms` |\n" +
            "| `src/App.tsx` | ~~99.5%~~ | _120_ |";
        const looseView = render(<MarkdownView text={looseAndTableMd} />);
        const taskCheckboxes = looseView.container.querySelectorAll<HTMLInputElement>(
            'input[type="checkbox"].md-task-checkbox',
        );
        expect(taskCheckboxes).toHaveLength(2);
        expect(taskCheckboxes[0]!.checked).toBe(true);
        expect(taskCheckboxes[1]!.checked).toBe(false);
        expect(looseView.container.textContent).not.toContain("[x]");
        expect(looseView.container.textContent).not.toContain("[ ]");
        expect(looseView.container.textContent).toContain("Done");
        expect(looseView.container.textContent).toContain("Todo");
        const tableCells = Array.from(looseView.container.querySelectorAll("tbody td"));
        expect(tableCells).toHaveLength(6);
        expect(tableCells[0]!.classList.contains("md-td--num")).toBe(false);
        expect(tableCells[1]!.classList.contains("md-td--num")).toBe(true);
        expect(tableCells[2]!.classList.contains("md-td--num")).toBe(true);
        expect(tableCells[3]!.classList.contains("md-td--num")).toBe(false);
        expect(tableCells[4]!.classList.contains("md-td--num")).toBe(true);
        expect(tableCells[5]!.classList.contains("md-td--num")).toBe(true);
        looseView.unmount();

        render(
            <TurnWorkGroup
                {...STEP_CB}
                groupId="grp-fail"
                isLive={false}
                items={[
                    T.toolStep(
                        "tf1",
                        "bash",
                        { command: "exit 1" },
                        { source: "driver", status: "failed", error: "Command exited with code 1" },
                    ),
                ]}
            />,
        );
        T.hasTexts(T.byId("turn-work-group"), "Command exited with code 1");
    });

    it("highlights and scrolls to requestedFileLine in WorkspaceSheet FilesTab, and formats 404 errors with Filter in workspace", async () => {
        const listWorkspaceFiles = vi.fn(async (_tid: string, query?: string) => ({
            files: query
                ? ["src/factors.py"].filter((f) => f.includes(query))
                : ["src/factors.py", "src/App.tsx"],
        }));
        const readWorkspaceFile = vi.fn(async (_tid: string, path: string) => {
            if (path.includes("missing.py")) {
                throw new Error(
                    "HTTP 404 for https://devshell.example.com/api/threads/t1/files?path=%2Fabs%2Fmissing.py",
                );
            }
            if (path.endsWith(".md")) {
                return {
                    path: "docs/README.md",
                    content: "# Hello Viewer\n\nRendered markdown body.",
                };
            }
            return {
                path: "src/factors.py",
                content: "line 1\nline 2\nconst answer = 42;\nline 4",
            };
        });
        const mockClient = {
            listWorkspaceFiles,
            readWorkspaceFile,
        } as unknown as HarnessClient;
        const onConsume = vi.fn();
        const onCloseSheet = vi.fn();
        const onInsertMention = vi.fn();
        const baseProps = T.makeWorkspaceSheetProps({
            tabs: [{ id: "tab-files", kind: "files" }],
            activeTabId: "tab-files",
            client: mockClient,
            activeThread: T.makeThread({ id: "t-file-1" }),
            onConsumeRequestedFile: onConsume,
            onCloseSheet,
            onInsertMention,
        });
        const { rerender } = render(
            <WorkspaceSheet
                {...baseProps}
                requestedFilePath="/home/aromatic/proj/src/factors.py"
                requestedFileLine={3}
            />,
        );
        const viewer = await screen.findByTestId("sheet-file-viewer");
        await waitFor(() => {
            const hl = viewer.querySelector('[data-line="3"][data-highlighted="true"]');
            expect(hl).not.toBeNull();
            expect(hl).toHaveTextContent("const answer = 42;");
        });
        expect(onConsume).toHaveBeenCalled();

        // Cite selected line to composer, toggle wrap, and search inside file
        T.clickId("fv-cite-btn", viewer);
        expect(onInsertMention).toHaveBeenCalledWith("src/factors.py:L3");
        T.clickId("fv-wrap-btn", viewer);
        expect(T.byId("sheet-file-code", viewer).className).toContain("fv-code--wrap");
        T.clickId("fv-find-btn", viewer);
        const findIn = within(T.byId("fv-find-bar", viewer)).getByLabelText("Find in file");
        T.typeIn(findIn, "answer");
        expect(T.byId("fv-find-bar", viewer)).toHaveTextContent("1/1");

        // Escape closes in-file find first, then returns to file tree (not closing sheet!),
        // but never steals Escape when an external input, terminal, or higher overlay is active
        const extTextarea = document.createElement("textarea");
        document.body.appendChild(extTextarea);
        extTextarea.focus();
        fireEvent.keyDown(extTextarea, { key: "Escape" });
        expect(screen.getByTestId("fv-find-bar")).toBeInTheDocument();
        expect(onCloseSheet).not.toHaveBeenCalled();
        extTextarea.remove();

        const extFindBar = document.createElement("div");
        extFindBar.className = "find-bar";
        document.body.appendChild(extFindBar);
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.getByTestId("fv-find-bar")).toBeInTheDocument();
        expect(onCloseSheet).not.toHaveBeenCalled();
        extFindBar.remove();

        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByTestId("fv-find-bar")).not.toBeInTheDocument();
        expect(onCloseSheet).not.toHaveBeenCalled();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByTestId("sheet-file-viewer")).not.toBeInTheDocument();
        expect(onCloseSheet).not.toHaveBeenCalled();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(onCloseSheet).toHaveBeenCalledTimes(1);

        // Markdown preview toggle + close button
        rerender(<WorkspaceSheet {...baseProps} requestedFilePath="docs/README.md" />);
        const mdViewer = await screen.findByTestId("sheet-file-viewer");
        await waitFor(() => expect(screen.getByTestId("fv-md-toggle")).toBeInTheDocument());
        T.clickId("fv-md-toggle", mdViewer);
        expect(T.byId("fv-markdown-preview", mdViewer)).toHaveTextContent("Hello Viewer");
        T.clickId("fv-close-btn", mdViewer);
        expect(screen.queryByTestId("fv-markdown-preview")).not.toBeInTheDocument();

        // Trigger 404 error and verify clean error + Filter in workspace action
        rerender(
            <WorkspaceSheet
                {...baseProps}
                requestedFilePath="/home/aromatic/other/missing.py"
                requestedFileLine={12}
            />,
        );
        const errBox = await screen.findByTestId("sheet-file-error");
        expect(errBox).toHaveTextContent("Could not open missing.py");
        expect(errBox).not.toHaveTextContent("https://devshell.example.com");
        T.clickBtn("Filter in workspace", errBox);
        const searchInput = screen.getByLabelText("Filter workspace files") as HTMLInputElement;
        expect(searchInput.value).toBe("missing.py");
    });

    it("guards ThreadDetailsCard Escape key, deduplicates live event_wait, and drops stale daemon activity on thread switch", async () => {
        const onClose = vi.fn();
        const onLoadThreadActivity = vi.fn(async (tid: string) =>
            tid === "t-a"
                ? {
                      subagents: [
                          {
                              id: "sub-a",
                              kind: "subagent" as const,
                              status: "running" as const,
                              label: "Thread A Worker",
                          },
                      ],
                      backgroundTasks: [
                          {
                              id: "wait:live-1",
                              kind: "wait" as const,
                              status: "waiting" as const,
                              label: "task build-1 (exit)",
                              detail: "event_wait",
                          },
                      ],
                      ports: [],
                      totalToolCalls: 1,
                  }
                : new Promise<never>(() => {}),
        );

        const waitItem = T.toolStep(
            "local-wait-step",
            "ds_event_wait",
            { events: [{ kind: "task", taskId: "build-1", on: "exit" }] },
            { seq: 1, status: "running" },
        );

        const { rerender } = render(
            <ThreadDetailsCard
                {...T.makeThreadDetailsProps({
                    activeThread: T.makeThread({ id: "t-a", runState: "running" }),
                    items: [waitItem],
                    onClose,
                    onLoadThreadActivity,
                })}
            />,
        );

        const card = T.byId("thread-details-card");
        await waitFor(() => {
            expect(card).toHaveTextContent("Thread A Worker");
        });
        // Live event_wait from daemon deduplicates local running event_wait step
        const waits = T.byId("details-active-waits", card);
        expect(within(waits).getAllByText(/task build-1/i).length).toBe(1);

        // Esc must be ignored when focused in input/textarea/terminal or when find-bar/menu is open
        const textarea = document.createElement("textarea");
        document.body.appendChild(textarea);
        textarea.focus();
        fireEvent.keyDown(textarea, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        textarea.remove();

        const menu = document.createElement("div");
        menu.setAttribute("role", "menu");
        document.body.appendChild(menu);
        fireEvent.keyDown(window, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        menu.remove();

        fireEvent.keyDown(window, { key: "Escape" });
        expect(onClose).toHaveBeenCalledTimes(1);

        // Switching to thread B immediately clears Thread A's daemon activity even before B resolves
        rerender(
            <ThreadDetailsCard
                {...T.makeThreadDetailsProps({
                    activeThread: T.makeThread({ id: "t-b", runState: "idle" }),
                    items: [],
                    onClose,
                    onLoadThreadActivity,
                })}
            />,
        );
        expect(T.byId("thread-details-card")).not.toHaveTextContent("Thread A Worker");
    });

    it("requires 2-step confirmation for StepItemView Restore checkpoint and WorkspaceSheet subagent termination", async () => {
        const onRollbackTurn = vi.fn();
        const turn = T.makeTurn({ id: "turn-rb", checkpointRef: "chk-42" });
        const stepItem = T.msgStep("assistant_message", "a-rb", "Done!", 2, T1);
        const { rerender, unmount } = render(
            <StepItemView
                {...STEP_CB}
                item={stepItem}
                turn={turn}
                showTurnFooter
                canRollback
                onRollbackTurn={onRollbackTurn}
            />,
        );

        T.clickBtn("Restore checkpoint");
        expect(onRollbackTurn).not.toHaveBeenCalled();
        const confirmWrap = T.byId("turn-restore-confirm");
        T.clickBtn("Cancel", confirmWrap);
        expect(onRollbackTurn).not.toHaveBeenCalled();
        T.noId("turn-restore-confirm");

        // If canRollback drops to false while confirmation is armed, confirmation must dismiss & reset
        T.clickBtn("Restore checkpoint");
        T.byId("turn-restore-confirm");
        rerender(
            <StepItemView
                {...STEP_CB}
                item={stepItem}
                turn={turn}
                showTurnFooter
                canRollback={false}
                onRollbackTurn={onRollbackTurn}
            />,
        );
        T.noId("turn-restore-confirm");
        rerender(
            <StepItemView
                {...STEP_CB}
                item={stepItem}
                turn={turn}
                showTurnFooter
                canRollback
                onRollbackTurn={onRollbackTurn}
            />,
        );
        T.noId("turn-restore-confirm");

        T.clickBtn("Restore checkpoint");
        T.clickBtn("Confirm Restore", T.byId("turn-restore-confirm"));
        expect(onRollbackTurn).toHaveBeenCalledWith("turn-rb");
        unmount();

        const terminateThread = vi.fn(async () => ({ ok: true }));
        const mainThread = T.makeThread({ id: "t-main", path: "/s1/main" });
        const childThread = T.makeThread({
            id: "t-sub",
            path: "/s1/main/worker",
            parentThreadId: "t-main",
            parentPath: "/s1/main",
        });
        render(
            <WorkspaceSheet
                {...T.makeWorkspaceSheetProps({
                    tabs: [{ id: "tab-sub", kind: "subagents" }],
                    activeTabId: "tab-sub",
                    client: { terminateThread } as unknown as HarnessClient,
                    activeThread: mainThread,
                    allThreads: [mainThread, childThread],
                })}
            />,
        );
        T.clickBtn("Terminate /s1/main/worker");
        expect(terminateThread).not.toHaveBeenCalled();
        T.clickBtn("Confirm Terminate");
        await waitFor(() =>
            expect(terminateThread).toHaveBeenCalledWith("t-sub", "Terminated from WebUI"),
        );
    });

    it("renders compact inline handoff divider with toggleable preview in StepItemView", () => {
        const handoffItem = mkHandoffNotice(
            "notice:handoff:h-1",
            "t-1",
            5,
            "Portable Handoff (Demo)\n\nOriginal Goal:\nShip decoupled handoff",
            4,
        );
        render(<StepItemView {...STEP_CB} item={handoffItem} drivers={[T.AGY_DRIVER]} />);
        const row = T.byId("handoff-completed-row");
        expect(row).toHaveTextContent("Context handed off");
        expect(row).toHaveTextContent("Neon");
        expect(row).toHaveTextContent("AN");
        T.noId("handoff-preview-panel");
        T.click(within(row).getByRole("button"));
        const panel = T.byId("handoff-preview-panel");
        expect(panel).toHaveTextContent("Prompt cache expired");
        expect(panel).toHaveTextContent("Ship decoupled handoff");
    });

    it("renders pending handoff row in ChatView (zh-CN) and exempts handoff notices from Zen filtering", () => {
        const thread = T.makeThread({
            id: "t-ho",
            driverInstanceId: "claude-cli",
            driverKind: "claude",
            model: "claude-opus-4-6",
            runState: "idle",
            pendingHandoff: {
                reason: "driver_switch",
                fromDriverInstanceId: "agy-acp",
                fromDriverKind: "acp",
                fromModel: "gemini-4-neon",
                sourceSeq: 3,
                createdAt: T0,
            },
        });
        const items = [
            T.msgStep("user_message", "u-ho-1", "Hello", 1, T0),
            {
                kind: "system_notice" as const,
                id: "notice:regular-info",
                threadId: "t-ho",
                seq: 2,
                level: "info" as const,
                text: "Hidden in zen mode",
                createdAt: T0,
            },
            mkHandoffNotice("notice:handoff:zen-keep", "t-ho", 3, "Portable Handoff summary", 1),
        ];
        T.withLocale("zh-CN", () => {
            render(
                <ChatView
                    {...T.makeChatViewProps({
                        activeThread: thread,
                        drivers: [T.AGY_DRIVER, T.CLAUDE_DRIVER],
                        globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, toolCallVisibility: "zen" },
                        threadDetail: T.makeThreadDetail({ seq: 3, eventLogId: "log-ho", items }),
                    })}
                />,
            );
            const pendingRow = T.byId("handoff-pending-row");
            expect(pendingRow).toHaveTextContent("已切换模型 · 上下文交接待处理");
            expect(pendingRow).toHaveTextContent("Neon");
            expect(pendingRow).toHaveTextContent("Opus 4.6");
            T.idHas("handoff-completed-row", "上下文已交接");
            T.noText("Hidden in zen mode");
        });
    });

    it("shows explicit cache-expired handoff copy and supports /handoff target picker & manual cancel", () => {
        const onHandoffThread = vi.fn();
        const expiredThread = T.makeThread({
            id: "t-ho-exp",
            driverInstanceId: "agy-acp",
            driverKind: "acp",
            model: "gemini-4-neon",
            runState: "idle",
            pendingHandoff: {
                reason: "cache_expired",
                fromDriverInstanceId: "agy-acp",
                fromDriverKind: "acp",
                fromModel: "gemini-4-neon",
                sourceSeq: 2,
                createdAt: T0,
            },
        });
        const detail = T.makeThreadDetail({
            seq: 2,
            eventLogId: "log-exp",
            items: [T.msgStep("user_message", "u-exp-1", "Hi", 1, T0)],
        });
        const baseChatProps = T.makeChatViewProps({
            activeThread: expiredThread,
            drivers: [T.AGY_DRIVER, T.CLAUDE_DRIVER],
            onHandoffThread,
            threadDetail: detail,
        });
        T.withLocale("zh-CN", () => {
            const { rerender } = render(<ChatView {...baseChatProps} />);
            const row = T.byId("handoff-pending-row");
            expect(row).toHaveTextContent("缓存已过期 · 上下文交接待处理");
            expect(row).toHaveTextContent("Neon");
            T.noId("handoff-cancel-btn");

            // Typing /handoff and submitting opens the target picker
            const ta = screen.getByLabelText("消息输入框");
            fireEvent.change(ta, { target: { value: "/handoff", selectionStart: 8 } });
            T.keyDown(ta, "Enter");
            const picker = T.byId("handoff-target-picker");
            expect(picker).toHaveTextContent("上下文交接目标");
            expect(picker).toHaveTextContent("当前模型全新会话");
            T.click(within(picker).getByText("Claude Opus 4.6"));
            expect(onHandoffThread).toHaveBeenCalledWith("t-ho-exp", {
                targetDriverInstanceId: "claude-cli",
                targetModel: "claude-opus-4-6",
            });
            T.noId("handoff-target-picker");

            // Manual pendingHandoff shows cancel button
            rerender(
                <ChatView
                    {...baseChatProps}
                    activeThread={{
                        ...expiredThread,
                        pendingHandoff: { ...expiredThread.pendingHandoff!, reason: "manual" },
                    }}
                />,
            );
            T.clickId("handoff-cancel-btn");
            expect(onHandoffThread).toHaveBeenCalledWith("t-ho-exp", { cancel: true });
        });
    });

    it("renders calm loading state when threadDetail is undefined, slices collapsed massive markdown, and lazily loads truncated tool output on expand", async () => {
        // 1) Never flash transcript-empty while threadDetail is still loading
        const { rerender, unmount } = render(
            <ChatView {...T.makeChatViewProps({ threadDetail: undefined })} />,
        );
        T.hasId("transcript-loading");
        T.noId("transcript-empty");

        rerender(
            <ChatView
                {...T.makeChatViewProps({ threadDetail: T.makeThreadDetail({ items: [] }) })}
            />,
        );
        T.noId("transcript-loading");
        T.hasId("transcript-empty");
        unmount();

        // 2) CollapsibleMessage slices massive collapsed assistant markdown instead of mounting full body
        const hugeBody = [
            "HEAD_PREVIEW_MARKER line 1",
            ...Array.from({ length: 120 }, (_, i) => `Body line ${i + 2}: ${"x".repeat(90)}`),
            "DEEP_TAIL_MARKER_XYZ",
        ].join("\n");
        const { unmount: unmountMsg } = render(
            <StepItemView
                {...STEP_CB}
                item={T.msgStep("assistant_message", "a-huge", hugeBody, 1, T0)}
            />,
        );
        expect(screen.getByText(/HEAD_PREVIEW_MARKER/)).toBeInTheDocument();
        expect(screen.queryByText(/DEEP_TAIL_MARKER_XYZ/)).not.toBeInTheDocument();
        T.clickId("message-collapse-toggle");
        expect(screen.getByText(/DEEP_TAIL_MARKER_XYZ/)).toBeInTheDocument();
        unmountMsg();

        // 3) Truncated completed tool_call lazily loads full output on expand
        const onLoadFullItem = vi.fn(async (_tid: string, _iid: string) =>
            T.toolStep(
                "tc-trunc",
                "ds_bash_run",
                { command: "cat huge.log" },
                { seq: 2, output: "line 1\n... full loaded output FINAL_LINE_999" },
            ),
        );
        render(
            <StepItemView
                {...STEP_CB}
                onLoadFullItem={onLoadFullItem}
                item={T.toolStep(
                    "tc-trunc",
                    "ds_bash_run",
                    { command: "cat huge.log" },
                    { seq: 2, output: "line 1\n...[truncated]" },
                )}
            />,
        );
        expect(onLoadFullItem).not.toHaveBeenCalled();
        T.clickBtn(/cat huge\.log/i);
        await waitFor(() => expect(onLoadFullItem).toHaveBeenCalledWith("t-main", "tc-trunc"));
        await waitFor(() =>
            expect(T.byId("tool-output-viewport")).toHaveTextContent("FINAL_LINE_999"),
        );
    });

    it("loads full tool output even when full length <= truncated display length and survives StrictMode double-mount", async () => {
        const prefix = "A".repeat(16_384);
        // Full output is 16,400 chars, while truncated display string (with suffix) is 16,427 chars (> 16,400)
        const fullOutput = `${prefix}EXACT_TAIL_16400`;
        const truncatedDisplay = `${prefix}\n...[output truncated — 16400 chars total]`;
        expect(fullOutput.length).toBeLessThan(truncatedDisplay.length);

        const resolvers: Array<() => void> = [];
        const onLoadFullItem = vi.fn(
            async () =>
                await new Promise<ReturnType<typeof T.toolStep>>((resolve) => {
                    resolvers.push(() =>
                        resolve(
                            T.toolStep(
                                "tc-strict-16400",
                                "ds_bash_run",
                                { command: "cat exact.log" },
                                { seq: 3, output: fullOutput },
                            ),
                        ),
                    );
                }),
        );

        render(
            <StrictMode>
                <StepItemView
                    {...STEP_CB}
                    onLoadFullItem={onLoadFullItem}
                    item={T.toolStep(
                        "tc-strict-16400",
                        "ds_bash_run",
                        { command: "cat exact.log" },
                        { seq: 3, status: "failed", output: truncatedDisplay },
                    )}
                />
            </StrictMode>,
        );

        // Under StrictMode double-mount, cleanup resets fetchedItemIdRef so the second mount fetches
        await waitFor(() => expect(onLoadFullItem).toHaveBeenCalledTimes(2));
        for (const release of resolvers) release();
        await waitFor(() =>
            expect(T.byId("tool-output-viewport")).toHaveTextContent("EXACT_TAIL_16400"),
        );
    });
});
