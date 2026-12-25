import {
    HarnessClient,
    WS_READY_STATE_OPEN,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type MemoryRecord,
    type ShellSnapshot,
    type ThreadDetailSnapshot,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import {
    DEFAULT_HARNESS_FALLBACK_URL,
    getStoredToken,
    resolveHarnessEndpoints,
} from "../src/lib/endpoint.js";
import { parseUnifiedPatch } from "../src/lib/format.js";
import { initTheme } from "../src/lib/theme.js";

class MockHarnessSocket implements WebSocketLike {
    readyState = WS_READY_STATE_OPEN;
    readonly sent: WsClientMessage[] = [];
    readonly commands: HarnessCommand[] = [];
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    addEventListener(type: string, listener: (event: unknown) => void): void {
        const set = this.listeners.get(type) ?? new Set();
        set.add(listener);
        this.listeners.set(type, set);
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.listeners.get(type)?.delete(listener);
    }

    send(data: string): void {
        const parsed = JSON.parse(data) as WsClientMessage;
        this.sent.push(parsed);
        if (parsed.type === "command") {
            this.commands.push(parsed.command);
            this.emitMessage({
                type: "command_ack",
                requestId: parsed.requestId,
                result: { ok: true },
            });
        }
    }

    close(): void {
        this.readyState = 3;
    }

    emitOpen(): void {
        this.dispatch("open", {});
    }

    emitMessage(message: WsServerMessage): void {
        this.dispatch("message", { data: JSON.stringify(message) });
    }

    private dispatch(type: string, event: unknown): void {
        const set = this.listeners.get(type);
        if (set === undefined) {
            return;
        }
        for (const listener of set) {
            listener(event);
        }
    }
}

function createSeededFixtures(options?: { useDiffSummaryFallback?: boolean }): {
    shell: ShellSnapshot;
    detail: ThreadDetailSnapshot;
    memories: MemoryRecord[];
} {
    const now = "2026-12-25T12:00:00.000Z";
    const mainThread = {
        id: "t-main",
        sid: "a7k2m9",
        projectId: "proj-1",
        path: "/a7k2m9/main",
        origin: "user" as const,
        lifecycle: "alive" as const,
        runState: "waiting_approval" as const,
        driverInstanceId: "drv-native",
        driverKind: "native" as const,
        model: "gpt-5.4",
        executionMode: "local-hybrid" as const,
        target: {
            instance: "local",
            path: "/repo/portable-devshell",
            worktree: {
                branch: "feat/harness-web",
                path: "/repo/.worktrees/harness-web",
            },
        },
        title: "Build Harness WebUI",
        pendingApprovalCount: 1,
        createdAt: now,
        updatedAt: now,
    };

    const childThread = {
        id: "t-child",
        sid: "a7k2m9",
        projectId: "proj-1",
        path: "/a7k2m9/main/codex-review",
        parentThreadId: "t-main",
        parentPath: "/a7k2m9/main",
        origin: "agent" as const,
        lifecycle: "alive" as const,
        runState: "running" as const,
        driverInstanceId: "drv-codex",
        driverKind: "codex" as const,
        model: "o4-mini",
        executionMode: "devshell-strict" as const,
        target: {
            instance: "local",
            path: "/repo/portable-devshell",
        },
        title: "Codex Diff Review",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
    };

    const pendingApproval = {
        id: "apr-1",
        threadId: "t-main",
        threadPath: "/a7k2m9/main",
        turnId: "turn-1",
        source: "bridge" as const,
        toolName: "ds_bash_run",
        summary: "Run pnpm test in extensions/harness/packages/web",
        input: { command: "pnpm test" },
        status: "pending" as const,
        createdAt: now,
    };

    const patchText = [
        "@@ -10,3 +10,4 @@",
        " export function App() {",
        "-    return <div>old</div>;",
        "+    return <main>DevShell Harness</main>;",
        "+}",
        "\\ No newline at end of file",
    ].join("\n");

    const shell: ShellSnapshot = {
        eventLogId: "log-1",
        seq: 10,
        projects: [
            {
                id: "proj-1",
                name: "portable-devshell",
                target: { instance: "local", path: "/repo/portable-devshell" },
                defaultDriverInstanceId: "drv-native",
                createdAt: now,
                updatedAt: now,
            },
        ],
        sessions: [
            {
                sid: "a7k2m9",
                projectId: "proj-1",
                title: "Build Harness WebUI",
                createdAt: now,
                updatedAt: now,
            },
        ],
        threads: [mainThread, childThread],
        pendingApprovals: [pendingApproval],
        drivers: [
            {
                config: {
                    id: "drv-native",
                    name: "Native Primary",
                    driver: "native",
                    enabled: true,
                    model: "gpt-5.4",
                },
                capabilities: {
                    streaming: true,
                    thinking: true,
                    resume: true,
                    steer: true,
                    followUp: true,
                    fork: true,
                    rollbackConversation: true,
                    approvalInterception: true,
                    mcpInjection: true,
                    disableBuiltinTools: true,
                    modelSelection: true,
                },
                available: true,
                detail: "In-process Native Engine",
            },
            {
                config: {
                    id: "drv-codex",
                    name: "Codex CLI",
                    driver: "codex",
                    enabled: true,
                    model: "o4-mini",
                },
                capabilities: {
                    streaming: true,
                    thinking: true,
                    resume: true,
                    steer: true,
                    followUp: true,
                    fork: false,
                    rollbackConversation: false,
                    approvalInterception: true,
                    mcpInjection: true,
                    disableBuiltinTools: true,
                    modelSelection: true,
                },
                available: true,
                detail: "codex app-server",
            },
        ],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [{ id: "ch-1", kind: "telegram", name: "Ops Bot", connected: true }],
        controlConnected: true,
    };

    const items: ThreadDetailSnapshot["items"] = [
        {
            kind: "user_message",
            id: "item-1",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 1,
            text: "Create the calm workspace UI",
            createdAt: now,
        },
        {
            kind: "thinking",
            id: "item-2",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 2,
            text: "Planning the sidebar tree, chat transcript, and context card.",
            createdAt: now,
        },
        {
            kind: "tool_call",
            id: "item-3",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 3,
            callId: "call-1",
            toolName: "ds_file_edit",
            source: "bridge",
            input: { path: "src/App.tsx" },
            status: "completed",
            output: "Updated src/App.tsx",
            durationMs: 42,
            createdAt: now,
        },
        {
            kind: "agent_event",
            id: "item-4",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 4,
            targetPath: "/a7k2m9/main/codex-review",
            eventKind: "spawned",
            summary: "Spawned Codex reviewer for diff inspection",
            createdAt: now,
        },
        ...(options?.useDiffSummaryFallback === true
            ? [
                  {
                      kind: "diff_summary" as const,
                      id: "item-diff-1",
                      threadId: "t-main",
                      turnId: "turn-1",
                      seq: 5,
                      files: [
                          {
                              path: "src/App.tsx",
                              additions: 2,
                              deletions: 1,
                              patch: patchText,
                          },
                      ],
                      checkpointRef: "chk-1",
                      createdAt: now,
                  },
              ]
            : []),
        {
            kind: "assistant_message",
            id: "item-5",
            threadId: "t-main",
            turnId: "turn-1",
            seq: 6,
            text: "Implemented the **calm workspace** with `useStableCallback`.",
            createdAt: now,
        },
    ];

    const detail: ThreadDetailSnapshot = {
        eventLogId: "log-1",
        seq: 10,
        thread: mainThread,
        turns: [
            {
                id: "turn-1",
                threadId: "t-main",
                state: "waiting_approval",
                inputText: "Create the calm workspace UI",
                mode: "followUp",
                checkpointRef: "chk-1",
                tokenUsage: {
                    inputTokens: 1200,
                    outputTokens: 450,
                    cachedTokens: 300,
                },
                startedAt: now,
            },
        ],
        items,
        children: [childThread],
        pendingApprovals: [pendingApproval],
        diff:
            options?.useDiffSummaryFallback === true
                ? []
                : [
                      {
                          path: "src/App.tsx",
                          status: "modified",
                          additions: 2,
                          deletions: 1,
                          patch: patchText,
                      },
                  ],
        diffComments: [],
    };

    const memories: MemoryRecord[] = [
        {
            id: "mem-1",
            scope: "project",
            projectId: "proj-1",
            key: "repo.formatting",
            title: "Strict Prettier Style",
            content: "Use 4 spaces, double quotes, trailing commas.",
            tags: ["style", "lint"],
            sourceThreadPath: "/a7k2m9/main",
            createdAt: now,
            updatedAt: now,
        },
    ];

    return { shell, detail, memories };
}

function createConnectedTestHarness(options?: {
    useDiffSummaryFallback?: boolean;
    viewportWidth?: number;
}) {
    if (options?.viewportWidth !== undefined) {
        Object.defineProperty(window, "innerWidth", {
            configurable: true,
            writable: true,
            value: options.viewportWidth,
        });
    } else {
        Object.defineProperty(window, "innerWidth", {
            configurable: true,
            writable: true,
            value: 1440,
        });
    }

    const { shell, detail, memories } = createSeededFixtures({
        useDiffSummaryFallback: options?.useDiffSummaryFallback,
    });

    const socket = new MockHarnessSocket();
    const client = new HarnessClient({
        baseUrl: "http://127.0.0.1:17920",
        webSocketFactory: () => socket,
        fetch: async () => ({
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({ memories }),
            text: async () => JSON.stringify({ memories }),
        }),
    });

    client.connect();
    socket.emitOpen();
    socket.emitMessage({
        type: "hello_ok",
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        eventLogId: "log-1",
        latestSeq: 10,
    });

    socket.emitMessage({ type: "shell_snapshot", snapshot: shell });
    client.selectThread("t-main");
    socket.emitMessage({ type: "thread_snapshot", snapshot: detail });

    return { client, socket };
}

describe("DevShell Harness WebUI", () => {
    it("resolves HTTP, WS, and /rpc endpoints and strips ?token= from browser history", () => {
        expect(DEFAULT_HARNESS_FALLBACK_URL).toBe("http://127.0.0.1:17920/");

        const standalone = resolveHarnessEndpoints("http://127.0.0.1:17920/");
        expect(standalone.baseUrl).toBe("http://127.0.0.1:17920");
        expect(standalone.wsUrl).toBe("ws://127.0.0.1:17920/ws");
        expect(standalone.rpcUrl).toBe("ws://127.0.0.1:17920/rpc");

        const proxied = resolveHarnessEndpoints(
            "https://dev.example.com/web/extensions/harness/index.html",
        );
        expect(proxied.baseUrl).toBe("https://dev.example.com/web/extensions/harness");
        expect(proxied.wsUrl).toBe("wss://dev.example.com/web/extensions/harness/ws");
        expect(proxied.rpcUrl).toBe("wss://dev.example.com/web/extensions/harness/rpc");

        // Persist ?token= to sessionStorage and strip it from window.location via replaceState
        window.history.replaceState(null, "", "/web/harness/?token=secret-tok-42&foo=1");
        const replaceSpy = vi.spyOn(window.history, "replaceState");
        const resolved = resolveHarnessEndpoints();
        expect(resolved.token).toBe("secret-tok-42");
        expect(getStoredToken()).toBe("secret-tok-42");
        expect(replaceSpy).toHaveBeenCalled();
        expect(window.location.search).not.toContain("token=");
        expect(window.location.search).toContain("foo=1");
        replaceSpy.mockRestore();
    });

    it("renders calm T3-style workspace with quiet sidebar, turn-level work folding, and collapsed approval details", () => {
        initTheme();
        const { client } = createConnectedTestHarness();
        render(<App client={client} />);

        // Brand present, NO noisy green Connected / IPC Ready pills during normal operation
        expect(screen.getByText("DevShell Harness")).toBeInTheDocument();
        expect(screen.queryByTestId("connection-alert-dot")).not.toBeInTheDocument();

        // Sidebar shows verbatim project name, monogram, and clean 2-line thread rows
        const tree = screen.getByRole("tree", { name: "Session threads" });
        expect(within(tree).getByText("portable-devshell")).toBeInTheDocument();
        expect(within(tree).getByText("Build Harness WebUI")).toBeInTheDocument();
        expect(within(tree).getByText("Codex Diff Review")).toBeInTheDocument();
        expect(within(tree).getByText("Native")).toBeInTheDocument();
        expect(within(tree).getByText("Codex")).toBeInTheDocument();

        // Turn-level work folding collapses thinking, tool_call, and agent_event by default
        const workGroup = screen.getByTestId("turn-work-group");
        expect(within(workGroup).getByText(/1 tool, 1 subagent/i)).toBeInTheDocument();
        expect(within(workGroup).queryByText("ds_file_edit")).not.toBeInTheDocument();

        // Clicking work group expands internal work steps
        fireEvent.click(within(workGroup).getByRole("button"));
        expect(within(workGroup).getByText("ds_file_edit")).toBeInTheDocument();
        expect(within(workGroup).getByText("/a7k2m9/main/codex-review")).toBeInTheDocument();

        // Assistant answer renders cleanly unboxed alongside checkpoint restore button
        expect(screen.getByText("useStableCallback")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Restore checkpoint/i })).toBeEnabled();

        // Approval banner collapses raw JSON input behind Details toggle
        const approvalBanner = screen.getByTestId("approval-banner");
        expect(within(approvalBanner).getByText("ds_bash_run")).toBeInTheDocument();
        expect(
            within(approvalBanner).queryByTestId("approval-input-payload"),
        ).not.toBeInTheDocument();

        fireEvent.click(within(approvalBanner).getByRole("button", { name: /Details/i }));
        expect(within(approvalBanner).getByTestId("approval-input-payload")).toHaveTextContent(
            "pnpm test",
        );

        client.disconnect();
    });

    it("dispatches approval.resolve command when clicking Approve in the banner", async () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        const banner = screen.getByTestId("approval-banner");
        fireEvent.click(within(banner).getByRole("button", { name: "Approve" }));

        await waitFor(() => {
            expect(socket.commands).toContainEqual({
                type: "approval.resolve",
                approvalId: "apr-1",
                decision: "approve",
            });
        });

        client.disconnect();
    });

    it("opens Settings Modal with Agent Providers Master-Detail and Dedicated Memory Panel backed by state.memories", async () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        // Open Agent Providers via bottom-left rail icon
        fireEvent.click(screen.getByRole("button", { name: "Providers & Environments" }));
        const modal = screen.getByTestId("settings-modal");
        expect(within(modal).getAllByText("Native Primary").length).toBeGreaterThanOrEqual(1);
        expect(within(modal).getByText("Codex CLI")).toBeInTheDocument();

        // Switch master-detail selection to Codex CLI
        fireEvent.click(within(modal).getByRole("button", { name: /Codex CLI/i }));
        expect(within(modal).getByDisplayValue("o4-mini")).toBeInTheDocument();
        expect(within(modal).getByText("MCP Injection")).toBeInTheDocument();

        // Switch to Memory tab — hydrated from client.refreshMemories()
        fireEvent.click(within(modal).getByRole("tab", { name: "Memory" }));
        await waitFor(() => {
            expect(within(modal).getByText("Strict Prettier Style")).toBeInTheDocument();
        });

        // Delete memory and emit memory.deleted event -> no zombie state remains
        fireEvent.click(
            within(modal).getByRole("button", { name: "Delete memory repo.formatting" }),
        );
        expect(socket.commands).toContainEqual({
            type: "memory.delete",
            memoryId: "mem-1",
        });

        act(() => {
            socket.emitMessage({
                type: "event_delta",
                events: [
                    {
                        eventLogId: "log-1",
                        seq: 11,
                        timestamp: "2026-12-25T12:01:00.000Z",
                        event: { type: "memory.deleted", memoryId: "mem-1" },
                    },
                ],
            });
        });
        expect(within(modal).queryByText("Strict Prettier Style")).not.toBeInTheDocument();

        client.disconnect();
    });

    it("opens Command Palette on Ctrl+K, searches sessions, and navigates with keyboard", () => {
        const { client } = createConnectedTestHarness();
        render(<App client={client} />);

        fireEvent.keyDown(window, { key: "k", ctrlKey: true });
        const palette = screen.getByTestId("command-palette");
        const input = within(palette).getByLabelText("Search commands, projects, and sessions");

        fireEvent.change(input, { target: { value: "codex-review" } });
        expect(within(palette).getByText("Codex Diff Review")).toBeInTheDocument();
        fireEvent.keyDown(input, { key: "Enter" });

        expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
        expect(client.getSnapshot().activeThreadId).toBe("t-child");

        client.disconnect();
    });

    it("falls back to diff_summary patches, handles no-newline marker, and supports inline comments on both deleted and added lines", () => {
        // Unit check for parseUnifiedPatch handling "\ No newline at end of file"
        const parsed = parseUnifiedPatch(
            ["@@ -10,2 +10,2 @@", "-old line", "+new line", "\\ No newline at end of file"].join(
                "\n",
            ),
        );
        expect(parsed.some((l) => l.kind === "meta")).toBe(true);
        expect(parsed.find((l) => l.kind === "del")?.commentLine).toBe(10);
        expect(parsed.find((l) => l.kind === "add")?.commentLine).toBe(10);

        const { client, socket } = createConnectedTestHarness({ useDiffSummaryFallback: true });
        render(<App client={client} />);

        const contextCard = screen.getByRole("complementary", { name: "Session context" });
        expect(within(contextCard).getAllByText("src/App.tsx").length).toBeGreaterThanOrEqual(1);

        // Comment on deleted line 11
        fireEvent.click(
            within(contextCard).getByRole("button", { name: "Comment on deleted line 11" }),
        );
        let commentBox = within(contextCard).getByTestId("diff-comment-box");
        fireEvent.change(within(commentBox).getByLabelText("Diff review comment"), {
            target: { value: "Keep legacy fallback check here." },
        });
        fireEvent.click(within(commentBox).getByRole("button", { name: "Save" }));

        expect(socket.commands).toContainEqual({
            type: "diff.add_comment",
            threadId: "t-main",
            filePath: "src/App.tsx",
            line: 11,
            body: "Keep legacy fallback check here.",
            sendToAgent: false,
        });

        // Comment on added line 11
        fireEvent.click(
            within(contextCard).getByRole("button", { name: "Comment on added line 11" }),
        );
        commentBox = within(contextCard).getByTestId("diff-comment-box");
        fireEvent.change(within(commentBox).getByLabelText("Diff review comment"), {
            target: { value: "Consider extracting semantic landmark wrapper." },
        });
        fireEvent.click(within(commentBox).getByRole("button", { name: /Send to Agent/i }));

        expect(socket.commands).toContainEqual({
            type: "diff.add_comment",
            threadId: "t-main",
            filePath: "src/App.tsx",
            line: 11,
            body: "Consider extracting semantic landmark wrapper.",
            sendToAgent: true,
        });

        client.disconnect();
    });

    it("defaults Context Card closed on narrow viewports and dismisses drawers via backdrop and Close button", () => {
        const { client } = createConnectedTestHarness({ viewportWidth: 768 });
        render(<App client={client} />);

        // Context card starts closed on <= 1180px
        expect(
            screen.queryByRole("complementary", { name: "Session context" }),
        ).not.toBeInTheDocument();

        // Open context card and dismiss via backdrop click
        fireEvent.click(screen.getByRole("button", { name: "Toggle context card" }));
        expect(screen.getByRole("complementary", { name: "Session context" })).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("context-backdrop"));
        expect(
            screen.queryByRole("complementary", { name: "Session context" }),
        ).not.toBeInTheDocument();

        // Open mobile sidebar and dismiss via backdrop click
        fireEvent.click(screen.getByRole("button", { name: "Open sidebar" }));
        expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("sidebar-backdrop"));
        expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();

        client.disconnect();
    });

    it("toggles dark and light theme and persists selection to localStorage", () => {
        initTheme();
        expect(document.documentElement.dataset.theme).toBe("dark");

        const { client } = createConnectedTestHarness();
        render(<App client={client} />);

        const toggleBtn = screen.getByRole("button", { name: "Toggle theme" });
        act(() => {
            fireEvent.click(toggleBtn);
        });
        expect(document.documentElement.dataset.theme).toBe("light");
        expect(globalThis.localStorage.getItem("devshell.harness.theme")).toBe("light");

        act(() => {
            fireEvent.click(toggleBtn);
        });
        expect(document.documentElement.dataset.theme).toBe("dark");
        expect(globalThis.localStorage.getItem("devshell.harness.theme")).toBe("dark");

        client.disconnect();
    });

    it("handles composer Enter (steer), Alt+Enter (follow-up), and ignores CJK IME Enter (keyCode 229)", () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        const promptInput = screen.getByLabelText("Message prompt");
        fireEvent.change(promptInput, { target: { value: "Focus on accessibility first" } });

        // IME composition Enter (keyCode 229) must NOT send
        fireEvent.keyDown(promptInput, { key: "Enter", keyCode: 229 });
        expect(socket.commands).toHaveLength(0);

        // Normal Enter sends steer while active
        fireEvent.keyDown(promptInput, { key: "Enter" });
        expect(socket.commands).toContainEqual({
            type: "thread.send",
            threadId: "t-main",
            message: "Focus on accessibility first",
            mode: "steer",
            executionMode: "local-hybrid",
        });

        // Alt+Enter queues follow-up
        fireEvent.change(promptInput, { target: { value: "Then run build check" } });
        fireEvent.keyDown(promptInput, { key: "Enter", altKey: true });

        expect(socket.commands).toContainEqual({
            type: "thread.send",
            threadId: "t-main",
            message: "Then run build check",
            mode: "followUp",
            executionMode: "local-hybrid",
        });

        client.disconnect();
    });

    it("opens in-thread FindBar on Ctrl+F and navigates matching transcript items", () => {
        const { client } = createConnectedTestHarness();
        render(<App client={client} />);

        fireEvent.keyDown(window, { key: "f", ctrlKey: true });
        const findBar = screen.getByTestId("find-bar");
        const searchInput = within(findBar).getByLabelText("Find in conversation");

        fireEvent.change(searchInput, { target: { value: "useStableCallback" } });
        expect(within(findBar).getByText("1 / 1")).toBeInTheDocument();

        fireEvent.keyDown(searchInput, { key: "Escape" });
        expect(screen.queryByTestId("find-bar")).not.toBeInTheDocument();

        client.disconnect();
    });
});
