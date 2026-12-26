import type { ThreadPlanStep } from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MarkdownView } from "../src/components/chat/MarkdownView.js";
import {
    StepItemView,
    TurnProcessGroup,
    TurnWorkGroup,
} from "../src/components/chat/StepItemView.js";
import { parseAnsiSegments } from "../src/components/inspector/TerminalDrawer.js";
import { ThreadDetailsCard } from "../src/components/inspector/ThreadDetailsCard.js";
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

    it("sub-groups consecutive reads/searches/commands and auto-expands latest live command", () => {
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
        const shellCard = T.byId("shell-tool-card", grp);
        T.hasTexts(shellCard, "$");
        expect(T.byId("tool-output-viewport", shellCard)).toHaveTextContent(
            "PASS test/App.test.tsx",
        );
        expect(within(grp).queryByText("completed")).not.toBeInTheDocument();
    });

    it("renders shell Show more/less toggle, floating Scroll to bottom pill, and exit code on failure", () => {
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
        const vp = T.byId("tool-output-viewport", card);
        Object.defineProperties(vp, {
            scrollHeight: { value: 600, configurable: true },
            clientHeight: { value: 280, configurable: true },
            scrollTop: { value: 40, writable: true, configurable: true },
        });
        fireEvent.scroll(vp);
        T.idHas("tool-output-scroll-pill", "Scroll to bottom", card);
        T.clickId("tool-output-scroll-pill", card);
        expect(vp.scrollTop).toBe(600);
        T.noId("tool-output-scroll-pill", card);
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
                        "ds_channel_send",
                        { channelId: "ops-telegram", text: "Build finished!" },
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
        T.hasTexts(
            await screen.findByTestId("thread-details-card"),
            "feat/harness-web",
            "1 subagent",
            "18k / 200k",
        );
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
        const quota = T.byId("details-quota-block", details);
        T.hasTexts(quota, "5h window", "62% left");
        const refreshBtn = within(quota).getByRole("button", { name: "Refresh Quota" });
        expect(refreshBtn).toBeDisabled();
        expect(refreshBtn.textContent).toMatch(/1m/i);
        T.clickId("branch-picker-trigger", details);
        T.clickRole("option", /main/i, T.byId("branch-picker-popover", details));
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
        expect(meter).toHaveTextContent("82k / 100k");
        expect(meter.getAttribute("title")).toContain(
            "Tools: 3 direct · 24 searchable (deferred-proxy) · DevShell on",
        );
        expect(card.querySelector<HTMLElement>(".details-context-tick")?.style.left).toBe("75%");
        const compactBtn = within(card).getByRole("button", { name: "Compact context" });
        expect(compactBtn.textContent?.trim()).toBe("");
        T.click(compactBtn);
        expect(onCompact).toHaveBeenCalledTimes(1);
        T.clickBtn("Toggle context breakdown");
        const bd = T.byId("details-context-breakdown");
        T.hasTexts(bd, "Progressive (proxy)");
        expect(within(bd).queryByText(/deferred-proxy/i)).not.toBeInTheDocument();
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
                    vcsStatus: { isGitRepo: false, branches: [] },
                })}
            />,
        );
        const noGit = T.byId("thread-details-card");
        T.idHas("branch-toolbar-nogit", "No git repo", noGit);
        expect(within(noGit).queryByText("main")).not.toBeInTheDocument();
        T.idHas("details-context-meter", "1.2k tok", noGit);
        expect(T.byId("details-context-meter", noGit)).not.toHaveTextContent("200k");
    });

    it("covers Markdown file-links/streaming safety, ANSI CR/256-color, failed tool auto-expand, and formatting helpers", () => {
        expect(formatReasoningEffortLabel("max")).toBe("Max");
        expect(
            resolveHarnessEndpoints("https://proxy.example.com/devshell/harness/").terminalUrl,
        ).toBe("wss://proxy.example.com/devshell/harness/terminal");
        const openedFiles: Array<{ path: string; line?: number }> = [];
        const ranCommands: string[] = [];
        const md =
            "See [syntax helper](src/lib/syntax.ts#L42) and **`src/App.tsx`**.\n\n```bash\necho safe\n```\n\n```bash\necho trailing \\\n```";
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

        const segs = parseAnsiSegments("Progress 10%\rProgress 100%\n\x1b[38;5;1mERR\x1b[0m");
        expect(segs[0]?.text).toBe("Progress 100%\n");
        expect(segs[1]).toMatchObject({ text: "ERR", className: "ansi-fg-red" });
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
});
