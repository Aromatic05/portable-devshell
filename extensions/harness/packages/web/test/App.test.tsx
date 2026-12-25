import {
    HarnessClient,
    WS_READY_STATE_OPEN,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type ShellSnapshot,
    type ThreadDetailSnapshot,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { resolveHarnessEndpoints } from "../src/lib/endpoint.js";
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

function createSeededFixtures(): {
    shell: ShellSnapshot;
    detail: ThreadDetailSnapshot;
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

    const detail: ThreadDetailSnapshot = {
        eventLogId: "log-1",
        seq: 10,
        thread: mainThread,
        turns: [
            {
                id: "turn-1",
                threadId: "t-main",
                state: "waiting_approval",
                inputText: "Create the 3-column harness UI",
                mode: "followUp",
                startedAt: now,
            },
        ],
        items: [
            {
                kind: "user_message",
                id: "item-1",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 1,
                text: "Create the 3-column harness UI",
                createdAt: now,
            },
            {
                kind: "thinking",
                id: "item-2",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 2,
                text: "Planning the sidebar tree, chat transcript, and Orca diff review panel.",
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
            {
                kind: "assistant_message",
                id: "item-5",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 5,
                text: "Implemented the **3-column workspace** with `useStableCallback`.",
                createdAt: now,
            },
        ],
        children: [childThread],
        pendingApprovals: [pendingApproval],
        diff: [
            {
                path: "src/App.tsx",
                status: "modified",
                additions: 2,
                deletions: 1,
                patch: [
                    "@@ -10,3 +10,4 @@",
                    " export function App() {",
                    "-    return <div>old</div>;",
                    "+    return <main>DevShell Harness</main>;",
                    "+}",
                ].join("\n"),
            },
        ],
        diffComments: [],
    };

    return { shell, detail };
}

function createConnectedTestHarness() {
    const socket = new MockHarnessSocket();
    const client = new HarnessClient({
        baseUrl: "http://127.0.0.1:4200",
        webSocketFactory: () => socket,
        fetch: async () => ({
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({ memories: [] }),
            text: async () => '{"memories":[]}',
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

    const { shell, detail } = createSeededFixtures();
    socket.emitMessage({ type: "shell_snapshot", snapshot: shell });
    client.selectThread("t-main");
    socket.emitMessage({ type: "thread_snapshot", snapshot: detail });

    return { client, socket };
}

describe("DevShell Harness WebUI", () => {
    it("resolves dynamic HTTP and WebSocket endpoints for standalone and proxied paths", () => {
        const standalone = resolveHarnessEndpoints("http://127.0.0.1:4200/");
        expect(standalone.baseUrl).toBe("http://127.0.0.1:4200");
        expect(standalone.wsUrl).toBe("ws://127.0.0.1:4200/ws");

        const proxied = resolveHarnessEndpoints(
            "https://dev.example.com/web/extensions/harness/index.html",
        );
        expect(proxied.baseUrl).toBe("https://dev.example.com/web/extensions/harness");
        expect(proxied.wsUrl).toBe("wss://dev.example.com/web/extensions/harness/ws");
    });

    it("renders 3-column workspace, hierarchical /<sid>/main/... tree, driver badges, and pending approval banner", () => {
        initTheme();
        const { client } = createConnectedTestHarness();
        render(<App client={client} />);

        // Sidebar brand, connection state, and hierarchical tree paths
        expect(screen.getByText("DevShell Harness")).toBeInTheDocument();
        expect(screen.getByTestId("connection-pill")).toHaveTextContent("Connected");

        const tree = screen.getByRole("tree", { name: "Session threads" });
        expect(within(tree).getByText("/a7k2m9/main")).toBeInTheDocument();
        expect(within(tree).getByText("/a7k2m9/main/codex-review")).toBeInTheDocument();
        expect(within(tree).getByText("Native")).toBeInTheDocument();
        expect(within(tree).getByText("Codex")).toBeInTheDocument();

        // Center transcript & pending approval banner
        expect(screen.getByText("Create the 3-column harness UI")).toBeInTheDocument();
        expect(screen.getByText("useStableCallback")).toBeInTheDocument();
        const approvalBanner = screen.getByTestId("approval-banner");
        expect(within(approvalBanner).getByText("ds_bash_run")).toBeInTheDocument();
        expect(
            within(approvalBanner).getByText("Run pnpm test in extensions/harness/packages/web"),
        ).toBeInTheDocument();

        client.disconnect();
    });

    it("dispatches approval.resolve command when clicking Approve in the banner", () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        const banner = screen.getByTestId("approval-banner");
        fireEvent.click(within(banner).getByRole("button", { name: "Approve" }));

        expect(socket.commands).toContainEqual({
            type: "approval.resolve",
            approvalId: "apr-1",
            decision: "approve",
        });

        client.disconnect();
    });

    it("switches right-panel tabs and submits an inline Diff review comment", () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        const inspector = screen.getByRole("complementary", { name: "Workspace inspector" });

        // Switch through Agents, Memory, System, then back to Diff
        fireEvent.click(within(inspector).getByRole("tab", { name: /Agents/i }));
        expect(within(inspector).getByText("Session Family")).toBeInTheDocument();
        expect(within(inspector).getByText("/a7k2m9/main/codex-review")).toBeInTheDocument();

        fireEvent.click(within(inspector).getByRole("tab", { name: /Memory/i }));
        expect(
            within(inspector).getByPlaceholderText("Search memory keys, content, tags..."),
        ).toBeInTheDocument();

        fireEvent.click(within(inspector).getByRole("tab", { name: /System/i }));
        expect(within(inspector).getByText("Engine Drivers Capability Matrix")).toBeInTheDocument();
        expect(within(inspector).getByText("Native Primary")).toBeInTheDocument();

        fireEvent.click(within(inspector).getByRole("tab", { name: /Diff/i }));

        // Click the added diff line (line 11) to open inline Orca-style review box
        fireEvent.click(
            within(inspector).getByRole("button", { name: "Comment on added line 11" }),
        );
        const commentBox = within(inspector).getByTestId("diff-comment-box");
        fireEvent.change(within(commentBox).getByLabelText("Diff review comment"), {
            target: { value: "Consider extracting semantic landmark wrapper." },
        });
        fireEvent.click(
            within(commentBox).getByRole("button", { name: /Comment & Send to Agent/i }),
        );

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

    it("handles composer Enter (steer when active) and Alt+Enter (queued follow-up)", () => {
        const { client, socket } = createConnectedTestHarness();
        render(<App client={client} />);

        const promptInput = screen.getByLabelText("Message prompt");
        fireEvent.change(promptInput, { target: { value: "Focus on accessibility first" } });
        fireEvent.keyDown(promptInput, { key: "Enter" });

        expect(socket.commands).toContainEqual({
            type: "thread.send",
            threadId: "t-main",
            message: "Focus on accessibility first",
            mode: "steer",
            executionMode: "local-hybrid",
        });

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
});
