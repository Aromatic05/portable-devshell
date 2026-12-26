import {
    HarnessClient,
    WS_READY_STATE_OPEN,
    type FetchLike,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    HARNESS_PROTOCOL_VERSION,
    type DirectoryBrowseResponse,
    type DriverUsageLimits,
    type HarnessCommand,
    type JsonValue,
    type MemoryRecord,
    type ShellSnapshot,
    type ThreadDetailSnapshot,
    type VcsStatusResponse,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { MarkdownView } from "../src/components/chat/MarkdownView.js";
import { TurnWorkGroup } from "../src/components/chat/StepItemView.js";
import { parseAnsiSegments } from "../src/components/inspector/TerminalDrawer.js";
import { ThreadDetailsCard } from "../src/components/inspector/ThreadDetailsCard.js";
import {
    DEFAULT_HARNESS_FALLBACK_URL,
    getStoredToken,
    resolveHarnessEndpoints,
} from "../src/lib/endpoint.js";
import { formatReasoningEffortLabel, parseUnifiedPatch } from "../src/lib/format.js";
import { initTheme } from "../src/lib/theme.js";

class MockHarnessSocket implements WebSocketLike {
    readyState = WS_READY_STATE_OPEN;
    readonly sent: WsClientMessage[] = [];
    readonly commands: HarnessCommand[] = [];
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
    private readonly onCommandResult?: (command: HarnessCommand) => JsonValue | undefined;

    constructor(onCommandResult?: (command: HarnessCommand) => JsonValue | undefined) {
        this.onCommandResult = onCommandResult;
    }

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
            const customResult = this.onCommandResult?.(parsed.command);
            this.emitMessage({
                type: "command_ack",
                requestId: parsed.requestId,
                result: customResult ?? { ok: true },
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

function createSeededFixtures(options?: {
    useDiffSummaryFallback?: boolean;
    driverUsageLimits?: DriverUsageLimits;
    emptyWorkspace?: boolean;
}): {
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
        reasoningEffort: "medium" as const,
        approvalProfile: "supervised" as const,
        executionMode: "local-hybrid" as const,
        contextWindow: 200_000,
        totalTokens: 18_000,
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
        suggestedRule: {
            toolName: "ds_bash_run",
            pattern: "pnpm *",
            label: "Allow `pnpm *` commands",
        },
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
        projects:
            options?.emptyWorkspace === true
                ? []
                : [
                      {
                          id: "proj-1",
                          name: "portable-devshell",
                          target: { instance: "local", path: "/repo/portable-devshell" },
                          defaultDriverInstanceId: "drv-native",
                          defaultModel: "gpt-5.4",
                          defaultApprovalProfile: "supervised",
                          defaultExecutionMode: "local-hybrid",
                          instructions: "Keep changes strictly typed.",
                          scripts: [{ id: "scr-1", name: "Test", command: "pnpm test" }],
                          createdAt: now,
                          updatedAt: now,
                      },
                  ],
        sessions:
            options?.emptyWorkspace === true
                ? []
                : [
                      {
                          sid: "a7k2m9",
                          projectId: "proj-1",
                          title: "Build Harness WebUI",
                          createdAt: now,
                          updatedAt: now,
                      },
                  ],
        threads: options?.emptyWorkspace === true ? [] : [mainThread, childThread],
        pendingApprovals: options?.emptyWorkspace === true ? [] : [pendingApproval],
        drivers: [
            {
                config: {
                    id: "drv-native",
                    name: "Native Primary",
                    driver: "native",
                    enabled: true,
                    model: "gpt-5.4",
                    accountTag: "NA",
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
                    reasoningEffort: true,
                },
                available: true,
                version: "1.2.0",
                detail: "In-process Native Engine",
                models: [
                    {
                        id: "gpt-5.4",
                        label: "GPT-5.4",
                        contextWindow: 200_000,
                        reasoningLevels: ["none", "low", "medium", "high", "xhigh"],
                        defaultEffort: "medium",
                    },
                    {
                        id: "gpt-5.4-mini",
                        label: "GPT-5.4 Mini",
                        contextWindow: 400_000,
                        reasoningLevels: ["low", "medium", "high"],
                    },
                ],
                reasoningLevels: ["none", "low", "medium", "high", "xhigh"],
                ...(options?.driverUsageLimits !== undefined
                    ? { usageLimits: options.driverUsageLimits }
                    : {}),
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
                    reasoningEffort: true,
                },
                available: true,
                detail: "codex app-server",
                models: [
                    {
                        id: "o4-mini",
                        label: "o4-mini",
                        contextWindow: 200_000,
                        reasoningLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "codex-max",
                        label: "Codex Max",
                        contextWindow: 400_000,
                        reasoningLevels: ["medium", "high", "xhigh"],
                    },
                ],
            },
        ],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [{ id: "ch-1", kind: "telegram", name: "Ops Bot", connected: true }],
        schedules: [
            {
                id: "sched-1",
                projectId: "proj-1",
                name: "Nightly Audit",
                cronExpr: "0 2 * * *",
                prompt: "Run full workspace lint and tests",
                driverInstanceId: "drv-native",
                enabled: true,
                createdAt: now,
            },
        ],
        favoriteModels: [],
        skills: [
            {
                name: "devshell-admin",
                description: "Configure and diagnose DevShell runtime",
                source: "skill",
            },
        ],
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
            text: "Planning the sidebar tree, chat transcript, and workspace sheet.",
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
            text: "Implemented the **calm workspace** with `useStableCallback`.\n\n```ts\nconst ready = true;\n```",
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
        queuedTurns: [
            {
                id: "turn-q1",
                threadId: "t-main",
                state: "queued",
                inputText: "Verify responsive layout after tests",
                mode: "followUp",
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
        diffComments: [
            {
                id: "cmt-1",
                threadId: "t-main",
                filePath: "src/App.tsx",
                line: 11,
                body: "Double check semantic landmark",
                resolved: false,
                createdAt: now,
            },
        ],
        availableCommands: [
            {
                name: "/review",
                description: "Run automated code review pass",
                source: "provider",
            },
        ],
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
    vcsStatus?: VcsStatusResponse;
    dirBrowse?: DirectoryBrowseResponse;
    driverUsageLimits?: DriverUsageLimits;
    emptyWorkspace?: boolean;
    onCommandResult?: (command: HarnessCommand) => JsonValue | undefined;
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
        driverUsageLimits: options?.driverUsageLimits,
        emptyWorkspace: options?.emptyWorkspace,
    });

    const mockFetch: FetchLike = async (input) => {
        if (input.includes("/api/fs/dirs")) {
            const payload: DirectoryBrowseResponse = options?.dirBrowse ?? {
                instance: "local",
                path: "/home/dev",
                homePath: "/home/dev",
                parentPath: "/home",
                exists: true,
                entries: [
                    { name: "workspace", path: "/home/dev/workspace", kind: "directory" },
                    { name: "demo-app", path: "/home/dev/demo-app", kind: "directory" },
                ],
            };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => payload,
                text: async () => JSON.stringify(payload),
            };
        }
        if (input.includes("/vcs")) {
            if (options?.vcsStatus !== undefined) {
                const payload = options.vcsStatus;
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => payload,
                    text: async () => JSON.stringify(payload),
                };
            }
            return {
                ok: false,
                status: 404,
                statusText: "Not Found",
                json: async () => ({ error: "not_found" }),
                text: async () => JSON.stringify({ error: "not_found" }),
            };
        }
        if (input.includes("/files")) {
            const payload = { files: ["src/App.tsx", "src/lib/syntax.ts"] };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => payload,
                text: async () => JSON.stringify(payload),
            };
        }
        if (input.includes("/file?")) {
            const payload = {
                path: "src/App.tsx",
                content: "export function App() {\n    return <main>DevShell Harness</main>;\n}",
            };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => payload,
                text: async () => JSON.stringify(payload),
            };
        }
        if (input.includes("/exec")) {
            const payload = {
                stdout: "All 12 tests passed\n",
                stderr: "",
                exitCode: 0,
            };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => payload,
                text: async () => JSON.stringify(payload),
            };
        }
        return {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({ memories }),
            text: async () => JSON.stringify({ memories }),
        };
    };

    const socket = new MockHarnessSocket(options?.onCommandResult);
    const client = new HarnessClient({
        baseUrl: "http://127.0.0.1:17920",
        webSocketFactory: () => socket,
        fetch: mockFetch,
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
    if (options?.emptyWorkspace !== true) {
        client.selectThread("t-main");
        socket.emitMessage({ type: "thread_snapshot", snapshot: detail });
    }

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

    it("renders Explorer-style collapsible subagent tree, turn work folding with tool arg previews, and syntax highlighted code", () => {
        initTheme();
        const { client } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            expect(screen.getByText("DevShell Harness")).toBeInTheDocument();
            expect(screen.queryByTestId("connection-alert-dot")).not.toBeInTheDocument();

            const tree = screen.getByRole("tree", { name: "Session threads" });
            expect(within(tree).getByText("portable-devshell")).toBeInTheDocument();
            expect(within(tree).getByText("Build Harness WebUI")).toBeInTheDocument();

            // Compact single-line subagent row displays semantic leaf name (codex-review)
            expect(within(tree).getByText("codex-review")).toBeInTheDocument();

            // Collapse subagent branch via child count pill
            const toggleBtn = within(tree).getByRole("button", {
                name: "Collapse subagents for Build Harness WebUI",
            });
            expect(toggleBtn).toHaveTextContent("1");
            fireEvent.click(toggleBtn);
            expect(within(tree).queryByText("codex-review")).not.toBeInTheDocument();

            // Expand subagent branch again
            fireEvent.click(
                within(tree).getByRole("button", {
                    name: "Expand subagents for Build Harness WebUI",
                }),
            );
            expect(within(tree).getByText("codex-review")).toBeInTheDocument();

            // Turn-level work folding collapses tool_call & displays 1-line arg preview when group expanded
            const workGroup = screen.getByTestId("turn-work-group");
            expect(within(workGroup).getByText(/1 tool, 1 subagent/i)).toBeInTheDocument();
            fireEvent.click(within(workGroup).getByRole("button"));
            expect(within(workGroup).getByText("ds_file_edit")).toBeInTheDocument();
            expect(within(workGroup).getByText("src/App.tsx")).toBeInTheDocument();

            // Syntax highlighted code block renders keyword span
            expect(screen.getByText("const")).toHaveClass("tok-kw");
            expect(screen.getByRole("button", { name: /Restore checkpoint/i })).toBeEnabled();
        } finally {
            client.disconnect();
        }
    });

    it("supports approval banner overflow rules (approve_rule / approve_project_rule) and queued turn Edit / Cancel", async () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            const banner = screen.getByTestId("approval-banner");
            expect(within(banner).queryByTestId("approval-input-payload")).not.toBeInTheDocument();
            fireEvent.click(within(banner).getByRole("button", { name: /Details/i }));
            expect(within(banner).getByTestId("approval-input-payload")).toHaveTextContent(
                "pnpm test",
            );

            // Open More approval rules overflow menu -> Allow Similar (Session) -> approve_rule
            fireEvent.click(within(banner).getByRole("button", { name: "More approval rules" }));
            const rulesMenu1 = within(banner).getByTestId("approval-rules-menu");
            fireEvent.click(within(rulesMenu1).getByRole("menuitem", { name: /Allow Similar/i }));
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "approval.resolve",
                    approvalId: "apr-1",
                    decision: "approve_rule",
                    rulePattern: "pnpm *",
                    ruleLabel: "Allow `pnpm *` commands",
                });
            });

            // Re-open More approval rules overflow menu -> Allow in Project -> approve_project_rule
            fireEvent.click(within(banner).getByRole("button", { name: "More approval rules" }));
            const rulesMenu2 = within(banner).getByTestId("approval-rules-menu");
            fireEvent.click(
                within(rulesMenu2).getByRole("menuitem", { name: /Allow in Project/i }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "approval.resolve",
                    approvalId: "apr-1",
                    decision: "approve_project_rule",
                    rulePattern: "pnpm *",
                    ruleLabel: "Allow `pnpm *` commands",
                });
            });

            // Real queued turns banner Edit & Cancel
            const queuedBanner = screen.getByTestId("queued-turns-banner");
            expect(
                within(queuedBanner).getByText("Verify responsive layout after tests"),
            ).toBeInTheDocument();

            fireEvent.click(
                within(queuedBanner).getByRole("button", { name: "Edit queued turn turn-q1" }),
            );
            const editInput = within(queuedBanner).getByLabelText("Edit queued message");
            fireEvent.change(editInput, { target: { value: "Verify mobile drawer layout" } });
            fireEvent.click(within(queuedBanner).getByRole("button", { name: "Save" }));
            expect(socket.commands).toContainEqual({
                type: "thread.edit_queued_turn",
                threadId: "t-main",
                turnId: "turn-q1",
                message: "Verify mobile drawer layout",
            });

            fireEvent.click(
                within(queuedBanner).getByRole("button", { name: "Cancel queued turn turn-q1" }),
            );
            expect(socket.commands).toContainEqual({
                type: "thread.cancel_queued_turn",
                threadId: "t-main",
                turnId: "turn-q1",
            });
        } finally {
            client.disconnect();
        }
    });

    it("operates the 3-column ModelPickerPopover (provider rail, search, favorite star, thinking level, 2D permissions)", () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.click(
                screen.getByRole("button", { name: "Select model and thinking level" }),
            );
            const picker = screen.getByTestId("model-picker-popover");

            // Switch provider rail to Codex CLI
            fireEvent.click(within(picker).getByRole("tab", { name: "Codex CLI" }));
            expect(within(picker).getByText("Codex Max")).toBeInTheDocument();

            // Search models
            const searchInput = within(picker).getByLabelText("Search models");
            fireEvent.change(searchInput, { target: { value: "max" } });
            expect(within(picker).queryByText("o4-mini")).not.toBeInTheDocument();
            expect(within(picker).getByText("Codex Max")).toBeInTheDocument();

            // Star favorite -> favorites.toggle
            fireEvent.click(within(picker).getByRole("button", { name: "Favorite codex-max" }));
            expect(socket.commands).toContainEqual({
                type: "favorites.toggle",
                driverInstanceId: "drv-codex",
                model: "codex-max",
            });

            // Select model -> thread.switch_driver
            fireEvent.click(within(picker).getByRole("option", { name: /Codex Max/i }));
            expect(socket.commands).toContainEqual({
                type: "thread.switch_driver",
                threadId: "t-main",
                driverInstanceId: "drv-codex",
                model: "codex-max",
            });

            // Select Thinking Level -> thread.update reasoningEffort
            fireEvent.click(within(picker).getByRole("radio", { name: "High" }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                reasoningEffort: "high",
            });

            // Switch 2D Permission via independent ComposerPermissionsPopover -> Workspace + Full DevShell
            const permTrigger = document.querySelector<HTMLButtonElement>(
                '[data-perm-popover-trigger="true"]',
            );
            expect(permTrigger).not.toBeNull();
            fireEvent.click(permTrigger!);
            const permPopover = screen.getByRole("dialog", {
                name: /Permissions and DevShell tools/i,
            });
            fireEvent.click(within(permPopover).getByRole("radio", { name: /^Workspace$/i }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                approvalProfile: "workspace-auto",
            });

            fireEvent.click(within(permPopover).getByRole("radio", { name: /Full DevShell/i }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                executionMode: "devshell-strict",
            });
        } finally {
            client.disconnect();
        }
    });

    it("triggers inline / slash command popover and runs /compact via keyboard Enter", () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            const promptInput = screen.getByLabelText("Message prompt");
            fireEvent.change(promptInput, { target: { value: "/comp", selectionStart: 5 } });

            const popover = screen.getByTestId("composer-trigger-popover");
            expect(within(popover).getByText("/compact")).toBeInTheDocument();

            fireEvent.keyDown(promptInput, { key: "Enter" });
            expect(socket.commands).toContainEqual({
                type: "thread.compact",
                threadId: "t-main",
            });
        } finally {
            client.disconnect();
        }
    });

    it("drives the 3-surface spatial architecture: ≡ ThreadDetailsCard, ▭ TerminalDrawer, and ◫ WorkspaceSheet (Open Panel -> Diff Unified/Split & Files)", async () => {
        const { client, socket } = createConnectedTestHarness({ useDiffSummaryFallback: true });
        try {
            render(<App client={client} />);

            // Unit check for parseUnifiedPatch handling "\ No newline at end of file"
            const parsed = parseUnifiedPatch(
                [
                    "@@ -10,2 +10,2 @@",
                    "-old line",
                    "+new line",
                    "\\ No newline at end of file",
                ].join("\n"),
            );
            expect(parsed.some((l) => l.kind === "meta")).toBe(true);

            // 1. Compact ThreadDetailsCard (≡) is open on desktop > 1180px and WorkspaceSheet (◫) starts closed
            const detailsCard = screen.getByTestId("thread-details-card");
            expect(within(detailsCard).getByText("feat/harness-web")).toBeInTheDocument();
            expect(within(detailsCard).getByText("1 subagent")).toBeInTheDocument();
            expect(within(detailsCard).getByText("18k / 200k")).toBeInTheDocument();
            expect(screen.queryByTestId("workspace-sheet")).not.toBeInTheDocument();

            // 2. Bottom TerminalDrawer (▭) opens and executes a command
            fireEvent.click(screen.getByRole("button", { name: "Toggle terminal drawer" }));
            const terminal = await screen.findByTestId("terminal-drawer");
            const cmdInput = within(terminal).getByLabelText("Terminal command");
            fireEvent.change(cmdInput, { target: { value: "pnpm test" } });
            fireEvent.submit(cmdInput.closest("form") as HTMLFormElement);

            await waitFor(() => {
                expect(within(terminal).getByText(/All 12 tests passed/i)).toBeInTheDocument();
                expect(within(terminal).getByText("exit 0")).toBeInTheDocument();
            });

            // 3. Right WorkspaceSheet (◫) opens to centered "Open Panel" launcher
            fireEvent.click(screen.getByRole("button", { name: "Toggle workspace sheet" }));
            const sheet = await screen.findByTestId("workspace-sheet");
            expect(within(sheet).getByTestId("sheet-open-panel")).toBeInTheDocument();

            // Open Diff from launcher -> test Unified/Split toggle, inline comments & resolve comment
            fireEvent.click(within(sheet).getByRole("button", { name: /Diff/i }));
            expect(await within(sheet).findByTestId("diff-panel")).toBeInTheDocument();

            // Comment on deleted line 11 & added line 11
            fireEvent.click(
                within(sheet).getByRole("button", { name: "Comment on deleted line 11" }),
            );
            const commentBox = within(sheet).getByTestId("diff-comment-box");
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

            // Resolve existing comment
            fireEvent.click(within(sheet).getByRole("button", { name: "Resolve" }));
            expect(socket.commands).toContainEqual({
                type: "diff.resolve_comment",
                threadId: "t-main",
                commentId: "cmt-1",
                resolved: true,
            });

            // Switch to Split diff view
            fireEvent.click(within(sheet).getByRole("button", { name: "Split" }));
            expect(within(sheet).getByTestId("diff-split-view")).toBeInTheDocument();

            // Add new tab -> Open Files -> browse and read workspace file
            fireEvent.click(within(sheet).getByRole("button", { name: "Open new panel tab" }));
            fireEvent.click(within(sheet).getByRole("button", { name: /Files/i }));
            await waitFor(() => {
                expect(
                    within(sheet).getByRole("option", { name: "src/lib/syntax.ts" }),
                ).toBeInTheDocument();
            });
            fireEvent.click(within(sheet).getByRole("option", { name: "src/App.tsx" }));
            await waitFor(() => {
                expect(within(sheet).getByTestId("sheet-file-viewer")).toHaveTextContent(
                    "DevShell Harness",
                );
            });
        } finally {
            client.disconnect();
        }
    });

    it("opens ProjectSettingsModal from sidebar gear icon and edits defaults, instructions, project memory, and scripts/schedules", async () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.click(
                screen.getByRole("button", { name: "Project settings for portable-devshell" }),
            );
            const editor = await screen.findByTestId("project-settings-editor");

            // General & Runtime: update default model and save
            const modelInput = within(editor).getByLabelText("Default Model");
            fireEvent.change(modelInput, { target: { value: "gpt-5.4-mini" } });
            fireEvent.click(within(editor).getByRole("button", { name: "Save Project Settings" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "project.update",
                        projectId: "proj-1",
                        defaultModel: "gpt-5.4-mini",
                    }),
                );
            });

            // Instructions sub-tab
            fireEvent.click(within(editor).getByRole("tab", { name: "Instructions" }));
            fireEvent.click(within(editor).getByRole("button", { name: "Strict TypeScript" }));
            fireEvent.click(within(editor).getByRole("button", { name: "Save Instructions" }));
            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "project.update",
                        projectId: "proj-1",
                        instructions: expect.stringContaining("Enforce strict TypeScript"),
                    }),
                );
            });

            // Project Memory sub-tab
            fireEvent.click(within(editor).getByRole("tab", { name: /Project Memory/i }));
            await waitFor(() => {
                expect(within(editor).getByText("Strict Prettier Style")).toBeInTheDocument();
            });

            // Scripts & Schedules left-rail tab: shows hydrated schedules & triggers Run now
            fireEvent.click(within(editor).getByRole("tab", { name: /Scripts & Schedules/i }));
            expect(within(editor).getByText("Nightly Audit")).toBeInTheDocument();
            fireEvent.click(within(editor).getByRole("button", { name: "Run now" }));
            expect(socket.commands).toContainEqual({
                type: "schedule.trigger",
                scheduleId: "sched-1",
            });
        } finally {
            client.disconnect();
        }
    });

    it("edits project approvalRules in unified left-rail ProjectSettingsModal and enforces modal mutual exclusion", async () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.click(
                screen.getByRole("button", { name: "Project settings for portable-devshell" }),
            );
            const editor = await screen.findByTestId("project-settings-editor");

            // Navigate to Permissions & ACL tab and add an approval rule
            fireEvent.click(within(editor).getByRole("tab", { name: /Permissions & ACL/i }));
            const permsPanel = within(editor).getByTestId("project-permissions-panel");

            fireEvent.change(within(permsPanel).getByLabelText("Tool Name"), {
                target: { value: "ds_bash_run" },
            });
            fireEvent.change(within(permsPanel).getByLabelText("Pattern (optional)"), {
                target: { value: "pnpm test*" },
            });
            fireEvent.change(within(permsPanel).getByLabelText("Description / Label (optional)"), {
                target: { value: "Allow test runner" },
            });
            fireEvent.click(within(permsPanel).getByRole("button", { name: "Add Rule" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "project.update",
                        projectId: "proj-1",
                        approvalRules: [
                            expect.objectContaining({
                                toolName: "ds_bash_run",
                                pattern: "pnpm test*",
                                label: "Allow test runner",
                                action: "allow",
                            }),
                        ],
                    }),
                );
            });

            // Mutual exclusion: opening SettingsModal via Ctrl+, closes ProjectSettingsModal
            fireEvent.keyDown(window, { key: ",", ctrlKey: true });
            expect(await screen.findByTestId("settings-modal")).toBeInTheDocument();
            expect(screen.queryByTestId("project-settings-editor")).not.toBeInTheDocument();
        } finally {
            client.disconnect();
        }
    });

    it("opens Settings Modal with Agent Providers Master-Detail, Refresh Probe, and Memory Panel backed by state.memories", async () => {
        const { client, socket } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.click(screen.getByRole("button", { name: "Providers & Environments" }));
            const modal = await screen.findByTestId("settings-modal");
            expect(within(modal).getAllByText("Native Primary").length).toBeGreaterThanOrEqual(1);
            expect(within(modal).getByText("Codex CLI")).toBeInTheDocument();

            // Click Refresh Probe -> driver.probe
            fireEvent.click(within(modal).getByRole("button", { name: "Refresh Probe" }));
            expect(socket.commands).toContainEqual({
                type: "driver.probe",
                driverInstanceId: "drv-native",
            });

            // Switch master-detail selection to Codex CLI
            fireEvent.click(within(modal).getByRole("button", { name: /Codex CLI/i }));
            expect(within(modal).getByDisplayValue("o4-mini")).toBeInTheDocument();
            expect(within(modal).getByText("MCP Injection")).toBeInTheDocument();

            // Switch to Memory tab
            fireEvent.click(within(modal).getByRole("tab", { name: "Memory" }));
            await waitFor(() => {
                expect(within(modal).getByText("Strict Prettier Style")).toBeInTheDocument();
            });

            // Delete memory and verify event_delta removes it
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
        } finally {
            client.disconnect();
        }
    });

    it("opens Command Palette on Ctrl+K, searches sessions, and navigates with keyboard", async () => {
        const { client } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.keyDown(window, { key: "k", ctrlKey: true });
            const palette = await screen.findByTestId("command-palette");
            const input = within(palette).getByLabelText("Search commands, projects, and sessions");

            fireEvent.change(input, { target: { value: "codex-review" } });
            expect(within(palette).getByText("Codex Diff Review")).toBeInTheDocument();
            fireEvent.keyDown(input, { key: "Enter" });

            expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
            expect(client.getSnapshot().activeThreadId).toBe("t-child");
        } finally {
            client.disconnect();
        }
    });

    it("drills down in CommandPalette from Sidebar + Add Project to ~/ directory browser and creates project", async () => {
        const { client, socket } = createConnectedTestHarness({
            emptyWorkspace: true,
            dirBrowse: {
                instance: "local",
                path: "/home/dev",
                homePath: "/home/dev",
                parentPath: "/home",
                exists: true,
                entries: [
                    {
                        name: "portable-devshell",
                        path: "/home/dev/portable-devshell",
                        kind: "directory",
                    },
                    { name: "sandbox-app", path: "/home/dev/sandbox-app", kind: "directory" },
                ],
            },
        });
        try {
            render(<App client={client} />);

            // Click Sidebar empty-state Add project -> opens CommandPalette directly in add-project view
            fireEvent.click(screen.getByRole("button", { name: "Add project" }));
            const palette = await screen.findByTestId("command-palette");
            expect(within(palette).getByText("Browse folder")).toBeInTheDocument();

            // Drill into ~/ directory browser
            fireEvent.click(within(palette).getByText("Browse folder"));
            await waitFor(() => {
                expect(within(palette).getByText("sandbox-app")).toBeInTheDocument();
            });

            // Submit the browsed folder to create project
            fireEvent.click(within(palette).getByRole("button", { name: /^Add/i }));
            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "project.create",
                        target: expect.objectContaining({
                            instance: "local",
                            path: "/home/dev",
                        }),
                    }),
                );
            });
        } finally {
            client.disconnect();
        }
    });

    it("switches git branches from BranchToolbar via vcs.switch_branch", async () => {
        const { client, socket } = createConnectedTestHarness({
            vcsStatus: {
                isGitRepo: true,
                currentBranch: "feat/harness-web",
                branches: [
                    { name: "feat/harness-web", current: true },
                    { name: "main", current: false },
                ],
            },
        });
        try {
            render(<App client={client} />);

            await waitFor(() => {
                expect(
                    screen.getAllByTestId("branch-picker-trigger").length,
                ).toBeGreaterThanOrEqual(1);
            });

            const detailsCard = screen.getByTestId("thread-details-card");
            fireEvent.click(within(detailsCard).getByTestId("branch-picker-trigger"));
            const popover = within(detailsCard).getByTestId("branch-picker-popover");
            expect(within(popover).getByText("main")).toBeInTheDocument();

            fireEvent.click(within(popover).getByRole("option", { name: /main/i }));
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "vcs.switch_branch",
                    threadId: "t-main",
                    branch: "main",
                    create: false,
                });
            });
        } finally {
            client.disconnect();
        }
    });

    it("displays provider quota bars and enforces Refresh Quota cooldown lock in ThreadDetailsCard", () => {
        const nowIso = new Date().toISOString();
        const futureCooldownIso = new Date(Date.now() + 90_000).toISOString();
        const { client } = createConnectedTestHarness({
            driverUsageLimits: {
                checkedAt: nowIso,
                nextAllowedAt: futureCooldownIso,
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
        try {
            render(<App client={client} />);

            const detailsCard = screen.getByTestId("thread-details-card");
            const quotaBlock = within(detailsCard).getByTestId("details-quota-block");
            expect(within(quotaBlock).getByText("5h window")).toBeInTheDocument();
            expect(within(quotaBlock).getByText("62% left")).toBeInTheDocument();

            const refreshBtn = within(quotaBlock).getByRole("button", { name: "Refresh Quota" });
            expect(refreshBtn).toBeDisabled();
            expect(refreshBtn.textContent).toMatch(/1m/i);
        } finally {
            client.disconnect();
        }
    });

    it("supports Launchpad scratch session CTA, Ctrl+Alt+N shortcut, and 0-project prompt submission without dropping prompt", async () => {
        const { client, socket } = createConnectedTestHarness({
            emptyWorkspace: true,
            onCommandResult: (command) => {
                if (command.type === "project.open_scratch") {
                    return { projectId: "proj-scratch", path: "/tmp/scratch", created: true };
                }
                if (command.type === "thread.create") {
                    return { threadId: "t-scratch-1" };
                }
                return undefined;
            },
        });
        try {
            render(<App client={client} />);

            // 1. Launchpad renders "Or start without a project" CTA
            const scratchBtn = screen.getByTestId("launchpad-scratch-cta");
            expect(scratchBtn).toHaveTextContent("Or start without a project");
            fireEvent.click(scratchBtn);

            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "project.open_scratch",
                    instance: "local",
                });
            });

            // 2. Ctrl+Alt+N triggers scratch session
            fireEvent.keyDown(window, { key: "n", ctrlKey: true, altKey: true });
            await waitFor(() => {
                const openScratchCalls = socket.commands.filter(
                    (c) => c.type === "project.open_scratch",
                );
                expect(openScratchCalls.length).toBeGreaterThanOrEqual(2);
            });

            // 3. Typing & submitting a prompt on Launchpad when 0 projects exist auto-opens scratch and sends message
            const promptInput = screen.getByLabelText("Message prompt");
            fireEvent.change(promptInput, { target: { value: "Bootstrap a quick script" } });
            fireEvent.keyDown(promptInput, { key: "Enter" });

            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "thread.send",
                    threadId: "t-scratch-1",
                    message: "Bootstrap a quick script",
                    mode: "followUp",
                    executionMode: "local-hybrid",
                });
            });
        } finally {
            client.disconnect();
        }
    });

    it("defaults ThreadDetailsCard closed on narrow viewports and dismisses drawers via backdrop", async () => {
        const { client } = createConnectedTestHarness({ viewportWidth: 768 });
        try {
            render(<App client={client} />);

            // Details card starts closed on <= 1180px
            expect(screen.queryByTestId("thread-details-card")).not.toBeInTheDocument();

            // Open workspace sheet and dismiss via backdrop click
            fireEvent.click(screen.getByRole("button", { name: "Toggle workspace sheet" }));
            expect(await screen.findByTestId("workspace-sheet")).toBeInTheDocument();
            fireEvent.click(screen.getByTestId("sheet-backdrop"));
            expect(screen.queryByTestId("workspace-sheet")).not.toBeInTheDocument();

            // Open mobile sidebar and dismiss via backdrop click
            fireEvent.click(screen.getByRole("button", { name: "Open sidebar" }));
            expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
            fireEvent.click(screen.getByTestId("sidebar-backdrop"));
            expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
        } finally {
            client.disconnect();
        }
    });

    it("toggles dark and light theme and persists selection to localStorage", () => {
        initTheme();
        expect(document.documentElement.dataset.theme).toBe("dark");

        const { client } = createConnectedTestHarness();
        try {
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
        } finally {
            client.disconnect();
        }
    });

    it("handles composer Enter (steer), Alt+Enter (follow-up), and ignores CJK IME Enter (keyCode 229)", () => {
        const { client, socket } = createConnectedTestHarness();
        try {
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
        } finally {
            client.disconnect();
        }
    });

    it("opens in-thread FindBar on Ctrl+F and navigates matching transcript items", () => {
        const { client } = createConnectedTestHarness();
        try {
            render(<App client={client} />);

            fireEvent.keyDown(window, { key: "f", ctrlKey: true });
            const findBar = screen.getByTestId("find-bar");
            const searchInput = within(findBar).getByLabelText("Find in conversation");

            fireEvent.change(searchInput, { target: { value: "useStableCallback" } });
            expect(within(findBar).getByText("1 / 1")).toBeInTheDocument();

            fireEvent.keyDown(searchInput, { key: "Escape" });
            expect(screen.queryByTestId("find-bar")).not.toBeInTheDocument();
        } finally {
            client.disconnect();
        }
    });

    it("covers Iter-D1 polish: reasoning max label, terminalUrl subpath, Markdown safety/links, ANSI CR/256, failed tool auto-expand, and non-git/unknown context window", () => {
        expect(formatReasoningEffortLabel("max")).toBe("Max");

        const endpoints = resolveHarnessEndpoints("https://proxy.example.com/devshell/harness/");
        expect(endpoints.terminalUrl).toBe("wss://proxy.example.com/devshell/harness/terminal");

        const openedFiles: Array<{ path: string; line?: number }> = [];
        const ranCommands: string[] = [];
        const { rerender } = render(
            <MarkdownView
                text={[
                    "See [syntax helper](src/lib/syntax.ts#L42) and **`src/App.tsx`**.",
                    "",
                    "```bash",
                    "echo safe",
                    "```",
                    "",
                    "```bash",
                    "echo trailing \\",
                    "```",
                ].join("\n")}
                streaming
                onOpenFile={(path, line) => openedFiles.push({ path, line })}
                onRunCommand={(cmd) => ranCommands.push(cmd)}
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: /syntax helper/i }));
        expect(openedFiles).toContainEqual({ path: "src/lib/syntax.ts", line: 42 });

        const strongCode = screen.getByRole("button", { name: "src/App.tsx" });
        expect(strongCode.closest("strong")).not.toBeNull();

        // While streaming, all Run buttons are disabled
        const runButtonsStreaming = screen.getAllByRole("button", { name: "Run in terminal" });
        expect(runButtonsStreaming).toHaveLength(2);
        expect(runButtonsStreaming[0]).toBeDisabled();
        expect(runButtonsStreaming[1]).toBeDisabled();

        // Once streaming completes, safe command is enabled, trailing-backslash continuation remains disabled
        rerender(
            <MarkdownView
                text={[
                    "```bash",
                    "echo safe",
                    "```",
                    "",
                    "```bash",
                    "echo trailing \\",
                    "```",
                ].join("\n")}
                streaming={false}
                onRunCommand={(cmd) => ranCommands.push(cmd)}
            />,
        );
        const runButtonsDone = screen.getAllByRole("button", { name: "Run in terminal" });
        expect(runButtonsDone[0]).not.toBeDisabled();
        expect(runButtonsDone[1]).toBeDisabled();
        fireEvent.click(runButtonsDone[0]);
        expect(ranCommands).toEqual(["echo safe"]);

        // ANSI carriage return overwrite + 256-color standard palette theme-aware class
        const ansiSegs = parseAnsiSegments("Progress 10%\rProgress 100%\n\x1b[38;5;1mERR\x1b[0m");
        expect(ansiSegs[0]?.text).toBe("Progress 100%\n");
        expect(ansiSegs[1]?.text).toBe("ERR");
        expect(ansiSegs[1]?.className).toBe("ansi-fg-red");

        // TurnWorkGroup auto-expands when a tool_call has status "failed"
        render(
            <TurnWorkGroup
                groupId="grp-fail"
                isLive={false}
                items={[
                    {
                        id: "tool-fail-1",
                        kind: "tool_call",
                        toolName: "bash",
                        source: "driver",
                        status: "failed",
                        input: { command: "exit 1" },
                        error: "Command exited with code 1",
                        createdAt: "2026-01-01T00:00:00.000Z",
                    },
                ]}
                onJumpToPath={() => undefined}
                onOpenDiffTab={() => undefined}
            />,
        );
        const workGroup = screen.getByTestId("turn-work-group");
        expect(within(workGroup).getByText("Command exited with code 1")).toBeInTheDocument();

        // ThreadDetailsCard does NOT fabricate "main" or "/ 200k" for non-git repo with unknown contextWindow
        render(
            <ThreadDetailsCard
                open
                activeThread={{
                    id: "t-nogit",
                    sid: "s-nogit",
                    path: "root",
                    title: "Scratch",
                    projectId: "p-nogit",
                    driverInstanceId: "drv-unknown",
                    driverKind: "claude",
                    lifecycle: "alive",
                    runState: "idle",
                    target: { instance: "local", path: "/tmp/scratch" },
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    pendingApprovalCount: 0,
                    totalTokens: 1200,
                }}
                allThreads={[]}
                drivers={[]}
                turns={[]}
                diffFiles={[]}
                vcsStatus={{ isGitRepo: false, branches: [] }}
                onOpenProjectSettings={() => undefined}
                onOpenDiffSheet={() => undefined}
                onOpenSubagentsSheet={() => undefined}
                onRunScript={() => undefined}
                onCompactContext={() => undefined}
            />,
        );
        const detailsCard = screen.getByTestId("thread-details-card");
        expect(within(detailsCard).getByTestId("branch-toolbar-nogit")).toHaveTextContent(
            "No git repo",
        );
        expect(within(detailsCard).queryByText("main")).not.toBeInTheDocument();
        expect(within(detailsCard).getByTestId("details-context-meter")).toHaveTextContent(
            "1.2k tok",
        );
        expect(within(detailsCard).getByTestId("details-context-meter")).not.toHaveTextContent(
            "200k",
        );
        expect(detailsCard.querySelector(".details-context-bar")).not.toBeNull();
        const compactBtn = within(detailsCard).getByRole("button", { name: "Compact context" });
        expect(compactBtn.textContent?.trim()).toBe("");
    });
});
