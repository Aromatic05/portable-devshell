import type * as C from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/components/chat/ChatComposer.js";
import { ChatView } from "../src/components/chat/ChatView.js";
import { StepItemView } from "../src/components/chat/StepItemView.js";
import { clearUiRenderStateCache, UiRenderView } from "../src/components/chat/UiRenderView.js";
import { DiffPanel } from "../src/components/inspector/DiffPanel.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";
import {
    byId,
    click,
    clickBtn,
    clickId,
    clickRole,
    createMockHarnessClient,
    DIFF_FILE,
    hasId,
    hasTexts,
    idHas,
    keyDown,
    makeChatViewProps,
    makeComposerProps,
    makeSidebarProps,
    makeThread,
    makeThreadDetail,
    makeTurn,
    mockClipboard,
    msgStep,
    noId,
    noText,
    NOW,
    renderHarnessApp,
    toolStep,
    typeIn,
    withLocale,
} from "./WebTestSupport.js";

const makeUiItem = (spec: C.UiRenderSpec, id = "ui-1"): C.UiRenderStepItem => ({
    kind: "ui_render",
    id,
    threadId: "t-main",
    turnId: "turn-1",
    seq: 10,
    createdAt: NOW,
    spec,
});

const mkOpts = (pairs: readonly [string, string][]) =>
    pairs.map(([value, label]) => ({ value, label }));
const mkBtn = (label: string, action: C.UiAction, variant?: "primary"): C.UiNode => ({
    type: "button",
    label,
    action,
    ...(variant ? { variant } : {}),
});
const mkChart = (
    chartType: "bar" | "donut",
    title: string,
    labels: string[],
    name: string,
    values: number[],
    unit?: string,
): C.UiNode => ({
    type: "chart",
    chartType,
    title,
    labels,
    series: [{ name, values }],
    ...(unit ? { unit } : {}),
});

describe("Intelligent UI renderer (UiRenderView)", () => {
    beforeEach(() => clearUiRenderStateCache());

    it("renders all 18 primitives plus sandbox visual, evaluates expressions, and sends interpolated prompts", () => {
        const onSendPrompt = vi.fn();
        const controlChildren: C.UiNode[] = [
            { type: "slider", label: "Node Count", bind: "nodes", min: 1, max: 10, unit: "x" },
            { type: "input", label: "Label", bind: "note", placeholder: "Enter label" },
            {
                type: "select",
                label: "Environment",
                bind: "env",
                variant: "dropdown",
                options: mkOpts([
                    ["dev", "Dev"],
                    ["prod", "Prod"],
                ]),
            },
            {
                type: "select",
                label: "Tier",
                bind: "tier",
                variant: "segmented",
                options: mkOpts([
                    ["std", "Std"],
                    ["pro", "Pro"],
                ]),
            },
            { type: "checkbox", label: "Auto-scale", bind: "autoscaling", variant: "toggle" },
            { type: "checkbox", label: "Enable alerts", bind: "enabled", variant: "checkbox" },
            { type: "text", text: "Alerts ON", visible: "enabled == true" },
        ];
        const dataChildren: C.UiNode[] = [
            {
                type: "table",
                searchable: true,
                sortable: true,
                columns: [
                    { key: "svc", label: "Service" },
                    { key: "lat", label: "Latency", align: "right" },
                    { key: "st", label: "Status", badge: true },
                ],
                rows: [
                    { svc: "api", lat: 120, st: "ok" },
                    { svc: "db", lat: 45, st: "ok" },
                ],
            },
            mkChart("bar", "Latency Chart", ["api", "db"], "p95", [120, 45], "ms"),
            mkChart("donut", "Share", ["A", "B"], "share", [70, 30]),
        ];
        const item = makeUiItem({
            title: "Capacity Planner",
            summary: "Target: {{nodes}} nodes",
            state: {
                nodes: 4,
                env: "prod",
                tier: "pro",
                note: "hello",
                autoscaling: true,
                enabled: false,
            },
            root: {
                type: "box",
                direction: "col",
                gap: "md",
                pad: "sm",
                border: true,
                children: [
                    {
                        type: "heading",
                        level: 2,
                        text: "Cluster ({{env}})",
                        subtitle: "Live estimate",
                    },
                    { type: "text", text: "Estimated **{{nodes * 2}} vCPU** ready" },
                    { type: "badge", text: "tier:{{tier}}", tone: "info" },
                    { type: "callout", title: "Note", text: "Active: {{note}}", tone: "warn" },
                    { type: "divider" },
                    {
                        type: "grid",
                        cols: 2,
                        children: [
                            {
                                type: "metric",
                                label: "Monthly Cost",
                                value: "${{nodes * 50}}",
                                delta: "+12%",
                                trend: "up",
                                sparkline: [10, 20, 18, 32],
                            },
                            { type: "progress", label: "Budget", value: "nodes * 10", max: 100 },
                        ],
                    },
                    {
                        type: "progress",
                        label: "Breakdown",
                        value: 0,
                        segments: [
                            { label: "CPU", value: 60, tone: "accent" },
                            { label: "IO", value: 40, tone: "success" },
                        ],
                    },
                    {
                        type: "tabs",
                        defaultTab: "t1",
                        tabs: [
                            { id: "t1", label: "Controls", children: controlChildren },
                            { id: "t2", label: "Data", children: dataChildren },
                        ],
                    },
                    {
                        type: "collapsible",
                        title: "Diff & Media",
                        defaultOpen: true,
                        children: [
                            { type: "code", code: "+added line\n-removed line", diff: true },
                            {
                                type: "image",
                                src: "https://example.com/diagram.png",
                                alt: "Topology",
                                caption: "Region map",
                            },
                            {
                                type: "svg",
                                title: "Mini SVG",
                                content:
                                    "<svg width='20' height='20'><circle cx='10' cy='10' r='8'/></svg>",
                            },
                        ],
                    },
                    {
                        type: "box",
                        direction: "row",
                        repeat: { items: ["alpha", "beta"], as: "item" },
                        children: [{ type: "badge", text: "item:{{item}}" }],
                    },
                    {
                        type: "box",
                        direction: "row",
                        children: [
                            mkBtn("Double", { type: "set", key: "nodes", expr: "nodes * 2" }),
                            mkBtn(
                                "Apply Plan",
                                {
                                    type: "send",
                                    prompt: "Scale {{env}} to {{nodes}} nodes ({{tier}})",
                                },
                                "primary",
                            ),
                            mkBtn("Reset", { type: "reset" }),
                        ],
                    },
                ],
            },
        });

        render(<UiRenderView item={item} onSendPrompt={onSendPrompt} />);
        hasTexts(undefined, "Capacity Planner", "$200", "item:alpha", "item:beta");
        noText("Alerts ON");

        typeIn(screen.getByRole("slider", { name: "Node Count" }), "6");
        hasTexts(undefined, "$300");

        click(screen.getByLabelText("Enable alerts"));
        hasTexts(undefined, "Alerts ON");

        clickBtn("Apply Plan");
        expect(onSendPrompt).toHaveBeenCalledWith("Scale prod to 6 nodes (pro)");

        clickRole("tab", "Data");
        hasTexts(undefined, "Latency Chart");
        typeIn(screen.getByLabelText("Filter table"), "db");
        const table = screen.getByRole("table");
        hasTexts(table, "db");
        noText("api", table);

        const frame = screen.getByTitle("Mini SVG");
        expect(frame.tagName).toBe("IFRAME");
        expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    });

    it("preserves user-adjusted state across unmount/remount and streaming spec updates", () => {
        const spec: C.UiRenderSpec = {
            state: { count: 2 },
            root: {
                type: "box",
                children: [
                    { type: "slider", label: "Count", bind: "count", min: 1, max: 10 },
                    { type: "text", text: "Val={{count}}" },
                ],
            },
        };
        const { unmount } = render(<UiRenderView item={makeUiItem(spec, "persist-1")} />);
        typeIn(screen.getByRole("slider", { name: "Count" }), "8");
        expect(screen.getByText("Val=8")).toBeInTheDocument();
        unmount();

        render(
            <UiRenderView
                item={makeUiItem({ ...spec, state: { count: 2, extra: "ok" } }, "persist-1")}
            />,
        );
        expect(screen.getByText("Val=8")).toBeInTheDocument();
    });

    it("isolates malformed nodes without crashing sibling nodes and normalizes model prop aliases", () => {
        const badNode = { type: "unknown_widget" } as unknown as C.UiNode;
        const loose = {
            type: "box",
            direction: "column",
            gap: 12,
            children: [
                badNode,
                {
                    type: "grid",
                    columns: 3,
                    gap: 8,
                    children: [
                        { type: "badge", label: "已完成" },
                        { type: "text", label: "Sibling still rendered" },
                    ],
                },
                { type: "table", columns: ["能力", "说明"], rows: [["metric", "数值指标卡"]] },
            ],
        } as unknown as C.UiNode;
        render(<UiRenderView item={makeUiItem({ root: loose }, "err-iso-1")} />);
        expect(byId("uir-node-error")).toBeInTheDocument();
        hasTexts(undefined, "Sibling still rendered", "已完成", "能力", "数值指标卡");
    });
});

describe("ChatComposer enhancements", () => {
    it("converts large pastes (>= 32KB) into pasted-text.txt attachments and supports prompt stash + queue shortcuts", async () => {
        localStorage.clear();
        const onUploadAttachment = vi.fn(async (i: { name: string; mimeType: string }) => ({
            id: "att-1",
            name: i.name,
            mimeType: i.mimeType,
            size: 40_000,
        }));
        const onSend = vi.fn(),
            onCancelQueuedTurn = vi.fn(),
            onSteerQueuedTurn = vi.fn();
        render(
            <ChatComposer
                {...makeComposerProps({
                    isRunning: true,
                    queuedTurns: [
                        makeTurn({ id: "q-1", state: "queued", inputText: "First queued" }),
                        makeTurn({ id: "q-2", state: "queued", inputText: "Latest queued" }),
                    ],
                    onCancelQueuedTurn,
                    onSteerQueuedTurn,
                    onUploadAttachment,
                    onSend,
                })}
            />,
        );

        const ta = screen.getByLabelText("Message prompt") as HTMLTextAreaElement;
        fireEvent.paste(ta, { clipboardData: { items: [], getData: () => "x".repeat(33_000) } });
        await waitFor(() =>
            expect(onUploadAttachment).toHaveBeenCalledWith(
                expect.objectContaining({ name: "pasted-text.txt", mimeType: "text/plain" }),
            ),
        );

        typeIn(ta, "Draft to stash");
        clickId("composer-stash-btn");
        expect(ta.value).toBe("");
        clickId("composer-stash-btn");
        expect(ta.value).toBe("Draft to stash");

        typeIn(ta, "");
        click(screen.getByLabelText("Remove pasted-text.txt"));
        keyDown(ta, "Enter", { ctrlKey: true });
        expect(onSteerQueuedTurn).toHaveBeenCalledWith("q-1", "First queued");

        keyDown(ta, "ArrowUp", { altKey: true });
        expect(onCancelQueuedTurn).toHaveBeenCalledWith("q-2");
        expect(ta.value).toBe("Latest queued");

        typeIn(ta, "/compact now");
        keyDown(ta, "Enter");
        expect(onSend).toHaveBeenCalledWith("/compact now", "followUp", undefined);
    });
});

describe("ChatView turn actions (Edit from here, Fork from here, Load earlier, Auto-resume)", () => {
    it("handles Fork from here, Edit from here (worktree vs non-worktree), Load earlier, and Usage Limit Auto-Resume", () => {
        const onForkThread = vi.fn(),
            onEditAndResend = vi.fn(),
            onLoadOlderItems = vi.fn(),
            onToggleAutoResume = vi.fn();
        const thread = makeThread({
            usageLimitResetAt: new Date(Date.now() + 120_000).toISOString(),
            usageLimitAutoResume: false,
        });
        render(
            <ChatView
                {...makeChatViewProps({
                    activeThread: thread,
                    allThreads: [thread],
                    threadDetail: makeThreadDetail({
                        seq: 10,
                        turns: [makeTurn({ id: "turn-1", checkpointRef: "chk-1" })],
                        items: [
                            msgStep("user_message", "u-1", "Original prompt", 1),
                            msgStep("assistant_message", "a-1", "Assistant answer", 2),
                        ],
                        hasMoreItems: true,
                        oldestItemSeq: 1,
                    }),
                    onForkThread,
                    onEditAndResend,
                    onLoadOlderItems,
                    onToggleAutoResume,
                })}
            />,
        );

        clickId("load-older-items-btn");
        expect(onLoadOlderItems).toHaveBeenCalledWith("t-main", 1);

        hasId("usage-limit-banner");
        click(screen.getByLabelText("Auto-resume"));
        expect(onToggleAutoResume).toHaveBeenCalledWith("t-main", true);

        clickId("turn-fork-btn");
        expect(onForkThread).toHaveBeenCalledWith("t-main", { fromTurnId: "turn-1" });

        clickId("user-edit-from-here-btn");
        expect(screen.getByRole("button", { name: "Restore files too" })).toBeDisabled();
        clickBtn("Keep files (conversation only)");
        hasId("composer-edit-banner");
        const ta = screen.getByLabelText("Message prompt") as HTMLTextAreaElement;
        expect(ta.value).toBe("Original prompt");
        typeIn(ta, "Edited prompt");
        keyDown(ta, "Enter");
        expect(onEditAndResend).toHaveBeenCalledWith({
            threadId: "t-main",
            turnId: "turn-1",
            message: "Edited prompt",
            restoreFiles: false,
        });
    });
});

describe("Sidebar grouping, Settle & Undo Toast", () => {
    it("hides side chats, groups shared groupId threads, shows Snoozed in tree, and pins unified Settled bar", () => {
        const threads = [
            makeThread({ id: "t-1", title: "Model A", groupId: "g-1", groupName: "Parallel Run" }),
            makeThread({ id: "t-2", title: "Model B", groupId: "g-1", groupName: "Parallel Run" }),
            makeThread({ id: "t-side", title: "Side Q", parentThreadId: "t-1", isSideChat: true }),
            makeThread({
                id: "t-snz",
                title: "Later Task",
                snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            makeThread({ id: "t-set", title: "Done Task", lifecycle: "settled" }),
            makeThread({ id: "t-arch", title: "Archived Task", lifecycle: "archived" }),
        ];
        render(<Sidebar {...makeSidebarProps({ threads, activeThreadId: "t-1" })} />);
        idHas("thread-group-g-1", "Parallel Run");
        expect(screen.queryByText("Side Q")).not.toBeInTheDocument();
        idHas("sidebar-snoozed-section", "Snoozed (1)");
        const bar = byId("sidebar-settled-dropzone");
        expect(bar).toHaveTextContent("Settled");
        expect(bar).toHaveTextContent("2");
    });

    it("opens inline Settled drill-down view with search, pagination (40 + Load more), 1-click Reopen, and Escape return", () => {
        const onSettleThread = vi.fn();
        const onUnarchiveThread = vi.fn();
        const onSelectThread = vi.fn();
        const settledThreads = Array.from({ length: 45 }, (_, i) =>
            makeThread({
                id: `t-set-${i}`,
                title: i === 0 ? "Target Settled Session" : `Settled Item ${i}`,
                lifecycle: i === 1 ? "archived" : "settled",
                updatedAt: new Date(Date.now() - i * 60_000).toISOString(),
                lastActivity: new Date(Date.now() - i * 60_000).toISOString(),
            }),
        );
        const threads = [makeThread({ id: "t-active", title: "Active Work" }), ...settledThreads];
        withLocale("zh-CN", () => {
            render(
                <Sidebar
                    {...makeSidebarProps({
                        threads,
                        activeThreadId: "t-active",
                        onSettleThread,
                        onUnarchiveThread,
                        onSelectThread,
                    })}
                />,
            );
            // Quick 1-click settle button on active row
            clickId("thread-settle-btn-t-active");
            expect(onSettleThread).toHaveBeenCalledWith("t-active", false);

            // Pinned bottom bar shows 已搞定 + 45
            const bar = byId("sidebar-settled-dropzone");
            expect(bar).toHaveTextContent("已搞定");
            expect(bar).toHaveTextContent("45");
            click(bar);

            const panel = byId("sidebar-settled-panel");
            expect(panel).toHaveTextContent("已搞定");
            expect(screen.getAllByTestId(/^settled-row-/u)).toHaveLength(40);
            const loadMore = byId("sidebar-settled-load-more", panel);
            expect(loadMore).toHaveTextContent("加载更多 (5)");
            click(loadMore);
            expect(screen.getAllByTestId(/^settled-row-/u)).toHaveLength(45);

            // 1-click Reopen for settled & archived rows
            clickId("settled-reopen-btn-t-set-0", panel);
            expect(onSettleThread).toHaveBeenCalledWith("t-set-0", true);
            clickId("settled-reopen-btn-t-set-1", panel);
            expect(onUnarchiveThread).toHaveBeenCalledWith("t-set-1");

            // Inline search inside settled panel
            typeIn(screen.getByPlaceholderText("搜索已搞定会话..."), "Target Settled");
            expect(screen.getAllByTestId(/^settled-row-/u)).toHaveLength(1);
            click(within(panel).getByText("Target Settled Session"));
            expect(onSelectThread).toHaveBeenCalledWith("t-set-0");

            // Escape returns to Projects tree
            keyDown(window, "Escape");
            noId("sidebar-settled-panel");
            hasId("sidebar-projects-header");
        });
    });

    it("settles a thread via quick button or context menu and undoes via 5-second Undo Toast", async () => {
        const { socket } = renderHarnessApp();
        clickId("thread-settle-btn-t-main");
        await socket.wait({ type: "thread.settle", threadId: "t-main", unsettle: false });
        const toast = byId("undo-toast");
        expect(toast).toHaveTextContent(/Settled/i);
        clickBtn("Undo", toast);
        await socket.wait({ type: "thread.settle", threadId: "t-main", unsettle: true });
    });
});

describe("DiffPanel AI commit message, Push, Create PR, and Copy file path", () => {
    it("invokes generateCommitMessage, pushThreadChanges, createPullRequest, and copies file path", async () => {
        const writeText = mockClipboard();
        const { client } = createMockHarnessClient();
        vi.spyOn(client, "generateCommitMessage").mockResolvedValue({
            message: "feat: add intelligent ui cards",
        });
        vi.spyOn(client, "pushThreadChanges").mockResolvedValue({
            ok: true,
            summary: "Pushed to origin/main",
        });
        vi.spyOn(client, "createPullRequest").mockResolvedValue({
            ok: true,
            summary: "Opened PR #42",
            prUrl: "https://example.com/pr/42",
        });

        render(
            <DiffPanel
                threadId="t-main"
                client={client}
                files={[DIFF_FILE]}
                comments={[]}
                onRefreshDiff={vi.fn()}
                onRefreshDiffAndVcs={vi.fn()}
                onSafe={async (p) => {
                    await p;
                }}
            />,
        );

        clickId("diff-ai-commit-btn");
        await waitFor(() =>
            expect((screen.getByLabelText("Commit message") as HTMLInputElement).value).toBe(
                "feat: add intelligent ui cards",
            ),
        );
        clickId("diff-push-btn");
        await waitFor(() => idHas("diff-vcs-feedback", "Pushed to origin/main"));
        clickId("diff-create-pr-btn");
        await waitFor(() => idHas("diff-vcs-feedback", "https://example.com/pr/42"));
        click(screen.getAllByRole("button", { name: "Copy file path" })[0]!);
        expect(writeText).toHaveBeenCalledWith("src/App.tsx");
    });

    it("8. Suggested Next Prompt (Tab accept), Composer Markdown list continuation, and MCP App ui:// inline render", async () => {
        render(
            <ChatComposer
                {...makeComposerProps({
                    draftKey: "md-sug-test",
                    selectedDriverId: "native-1",
                    approvalProfile: "workspace-auto",
                    leftActionLabel: "New",
                    suggestedPrompt: "Run the test suite to verify",
                })}
            />,
        );
        const ta = screen.getByLabelText("Message prompt") as HTMLTextAreaElement;
        expect(ta.placeholder).toContain("Run the test suite to verify");
        keyDown(ta, "Tab");
        expect(ta.value).toBe("Run the test suite to verify");

        fireEvent.change(ta, { target: { value: "- item 1", selectionStart: 8, selectionEnd: 8 } });
        ta.setSelectionRange(8, 8);
        keyDown(ta, "Enter", { shiftKey: true });
        expect(ta.value).toBe("- item 1\n- ");

        const mcpItem = toolStep(
            "tc-mcp-ui",
            "mcp__viz__show",
            {},
            {
                source: "mcp",
                output: JSON.stringify({
                    uri: "ui://viz/dashboard",
                    mimeType: "text/html+mcp",
                    text: "<div>MCP App Widget</div>",
                }),
            },
        );
        const { container } = render(
            <StepItemView item={mcpItem} onOpenDiffTab={vi.fn()} onJumpToPath={vi.fn()} />,
        );
        click(container.querySelector("button")!);
        await waitFor(() => {
            const frame = container.querySelector(
                "iframe.uir-sandbox-frame",
            ) as HTMLIFrameElement | null;
            expect(frame?.getAttribute("srcdoc")).toContain("MCP App Widget");
        });
    });
});
