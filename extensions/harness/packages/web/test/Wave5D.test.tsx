import {
    HarnessClient,
    WS_READY_STATE_OPEN,
    type FetchLike,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    HARNESS_PROTOCOL_VERSION,
    type BotAdapterDescriptor,
    type BotStatusEntry,
    type GlobalSettings,
    type HarnessCommand,
    type JsonValue,
    type ShellSnapshot,
    type ThreadDetailSnapshot,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { BotsView } from "../src/components/bots/BotsView.js";
import { ComposerPermissionsPopover } from "../src/components/chat/ComposerPermissionsPopover.js";
import { ThreadDetailsCard } from "../src/components/inspector/ThreadDetailsCard.js";
import { NewThreadModal } from "../src/components/modals/NewThreadModal.js";

class MockSocket implements WebSocketLike {
    readyState = WS_READY_STATE_OPEN;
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
        if (parsed.type === "command") {
            this.commands.push(parsed.command);
            const result = this.onCommandResult?.(parsed.command) ?? { ok: true };
            this.emitMessage({
                type: "command_ack",
                requestId: parsed.requestId,
                result,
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

const NOW = "2026-12-26T02:00:00.000Z";

const SAMPLE_ADAPTERS: readonly BotAdapterDescriptor[] = [
    {
        kind: "webhook",
        label: "Webhook",
        description: "Generic outbound and inbound HTTP webhook bot adapter.",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: false,
    },
    {
        kind: "telegram",
        label: "Telegram",
        description: "Telegram Bot API adapter.",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
    },
];

const SAMPLE_BOTS: readonly BotStatusEntry[] = [
    {
        config: {
            id: "bot-1",
            name: "CI Alerts",
            kind: "webhook",
            enabled: true,
            defaultProjectId: "proj-1",
            defaultDriverInstanceId: "drv-native",
            defaultApprovalProfile: "workspace-auto",
            defaultExecutionMode: "devshell-strict",
            outboundUrl: "https://hooks.example.com/ci",
            eventSubscriptions: ["turn.completed", "turn.failed"],
            createdAt: NOW,
            updatedAt: NOW,
        },
        status: "running",
        connected: true,
        messagesIn: 4,
        messagesOut: 9,
    },
];

function createWave5Harness(options?: {
    globalSettings?: Partial<GlobalSettings>;
    bots?: readonly BotStatusEntry[];
    botAdapters?: readonly BotAdapterDescriptor[];
    threadRunState?: "idle" | "running";
    threadExecutionMode?: "local-hybrid" | "devshell-strict" | "devshell-disabled";
    threadApprovalProfile?: "plan" | "supervised" | "workspace-auto" | "full-auto";
    onCommandResult?: (command: HarnessCommand) => JsonValue | undefined;
}) {
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1440,
    });

    const mergedSettings: GlobalSettings = {
        ...DEFAULT_GLOBAL_SETTINGS,
        ...(options?.globalSettings ?? {}),
    };

    const mainThread = {
        id: "t-main",
        sid: "s1",
        projectId: "proj-1",
        path: "/s1/main",
        origin: "user" as const,
        lifecycle: "alive" as const,
        runState: options?.threadRunState ?? ("idle" as const),
        driverInstanceId: "drv-native",
        driverKind: "native" as const,
        model: "gpt-5.4",
        approvalProfile: options?.threadApprovalProfile ?? "supervised",
        executionMode: options?.threadExecutionMode ?? "local-hybrid",
        contextWindow: 200_000,
        latestInputTokens: 60_000,
        latestCachedTokens: 20_000,
        latestOutputTokens: 4_000,
        totalTokens: 84_000,
        target: { instance: "local", path: "/repo/app" },
        title: "Main Session",
        pendingApprovalCount: 0,
        createdAt: NOW,
        updatedAt: NOW,
    };

    const botThread = {
        id: "t-bot-1",
        sid: "s2",
        projectId: "proj-1",
        path: "/s2/bot",
        origin: "bot" as const,
        lifecycle: "alive" as const,
        runState: "completed" as const,
        driverInstanceId: "drv-native",
        driverKind: "native" as const,
        model: "gpt-5.4",
        approvalProfile: "workspace-auto" as const,
        executionMode: "local-hybrid" as const,
        target: { instance: "local", path: "/repo/app" },
        title: "Deploy Bot Alert",
        pendingApprovalCount: 0,
        createdAt: NOW,
        updatedAt: NOW,
    };

    const shell: ShellSnapshot = {
        eventLogId: "log-w5",
        seq: 5,
        projects: [
            {
                id: "proj-1",
                name: "app-repo",
                target: { instance: "local", path: "/repo/app" },
                createdAt: NOW,
                updatedAt: NOW,
            },
        ],
        sessions: [
            {
                sid: "s1",
                projectId: "proj-1",
                title: "Main Session",
                createdAt: NOW,
                updatedAt: NOW,
            },
            {
                sid: "s2",
                projectId: "proj-1",
                title: "Deploy Bot Alert",
                createdAt: NOW,
                updatedAt: NOW,
            },
        ],
        threads: [mainThread, botThread],
        pendingApprovals: [],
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
                    reasoningEffort: true,
                },
                available: true,
                models: [{ id: "gpt-5.4", label: "GPT-5.4", contextWindow: 200_000 }],
            },
        ],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [],
        schedules: [],
        favoriteModels: [],
        skills: [],
        controlConnected: true,
        globalSettings: mergedSettings,
        bots: options?.bots ?? SAMPLE_BOTS,
        botAdapters: options?.botAdapters ?? SAMPLE_ADAPTERS,
    };

    const detail: ThreadDetailSnapshot = {
        eventLogId: "log-w5",
        seq: 5,
        thread: mainThread,
        turns: [
            {
                id: "turn-1",
                threadId: "t-main",
                state: "completed",
                inputText: "Check build",
                mode: "followUp",
                startedAt: NOW,
            },
        ],
        queuedTurns: [],
        items: [
            {
                kind: "user_message",
                id: "i-user",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 1,
                text: "Check build",
                createdAt: NOW,
            },
            {
                kind: "thinking",
                id: "i-think",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 2,
                text: "Checking repository scripts",
                createdAt: NOW,
            },
            {
                kind: "tool_call",
                id: "i-tool-ok",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 3,
                callId: "c-ok",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "package.json" },
                status: "completed",
                output: "{}",
                createdAt: NOW,
            },
            {
                kind: "tool_call",
                id: "i-tool-fail",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 4,
                callId: "c-fail",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pnpm lint" },
                status: "failed",
                error: "Lint failed",
                createdAt: NOW,
            },
            {
                kind: "assistant_message",
                id: "i-asst",
                threadId: "t-main",
                turnId: "turn-1",
                seq: 5,
                text: "Build finished with lint warnings.",
                createdAt: NOW,
            },
        ],
        children: [],
        pendingApprovals: [],
        diff: [],
        diffComments: [],
        availableCommands: [],
        toolSurfaceStats: {
            directCount: 4,
            searchableCount: 18,
            exposureMode: "deferred",
            devshellEnabled: true,
        },
    };

    const mockFetch: FetchLike = async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ memories: [] }),
        text: async () => JSON.stringify({ memories: [] }),
    });

    const socket = new MockSocket(options?.onCommandResult);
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
        eventLogId: "log-w5",
        latestSeq: 5,
    });
    socket.emitMessage({ type: "shell_snapshot", snapshot: shell });
    client.selectThread("t-main");
    socket.emitMessage({ type: "thread_snapshot", snapshot: detail });

    return { client, socket };
}

describe("Wave 5D: BotsView, ComposerPermissionsPopover, GlobalSettings & ThreadDetailsCard", () => {
    it("navigates to standalone Bots view from Sidebar, runs bot actions, and jumps to bot thread", async () => {
        const { client, socket } = createWave5Harness({
            onCommandResult: (cmd) => {
                if (cmd.type === "bot.test") {
                    return { ok: true, message: "HTTP 200 OK" };
                }
                return { ok: true };
            },
        });
        try {
            render(<App client={client} />);

            // Sidebar Bots button displays running badge "1"
            const botsBtn = screen.getByTestId("sidebar-bots-btn");
            expect(botsBtn).toHaveTextContent("Bots");
            expect(botsBtn).toHaveTextContent("1");

            // Click Bots -> renders BotsView (default tab: Bot Sessions)
            fireEvent.click(botsBtn);
            const botsView = await screen.findByTestId("bots-view");
            expect(within(botsView).getByText("1 running")).toBeInTheDocument();
            expect(within(botsView).getByText("Deploy Bot Alert")).toBeInTheDocument();

            // Switch to Channels tab -> verify CI Alerts channel and run Test action
            fireEvent.click(within(botsView).getByTestId("bots-tab-channels"));
            expect(within(botsView).getByText("CI Alerts")).toBeInTheDocument();

            // Click Test on channel card -> sends bot.test and displays result
            fireEvent.click(within(botsView).getByRole("button", { name: /^Test$/i }));
            await waitFor(() => {
                expect(socket.commands).toContainEqual({ type: "bot.test", botId: "bot-1" });
                expect(within(botsView).getByText("HTTP 200 OK")).toBeInTheDocument();
            });

            // Switch back to Bot Sessions and click Open Chat -> returns to chat view with bot thread selected
            fireEvent.click(within(botsView).getByTestId("bots-tab-sessions"));
            fireEvent.click(within(botsView).getByTestId("open-bot-chat-t-bot-1"));
            expect(screen.queryByTestId("bots-view")).not.toBeInTheDocument();
            expect(client.getSnapshot().activeThreadId).toBe("t-bot-1");
        } finally {
            client.disconnect();
        }
    });

    it("creates, edits, toggles, and deletes bots in BotsView", async () => {
        const onUpsertBot = vi.fn(async () => undefined);
        const onDeleteBot = vi.fn(async () => undefined);
        const onSetBotEnabled = vi.fn(async () => undefined);
        const onTestBot = vi.fn(async () => ({ ok: true, message: "Delivered" }));

        render(
            <BotsView
                bots={SAMPLE_BOTS}
                botAdapters={SAMPLE_ADAPTERS}
                projects={[
                    {
                        id: "proj-1",
                        name: "app-repo",
                        target: { instance: "local", path: "/repo/app" },
                        createdAt: NOW,
                        updatedAt: NOW,
                    },
                ]}
                drivers={[]}
                botThreads={[]}
                onUpsertBot={onUpsertBot}
                onDeleteBot={onDeleteBot}
                onSetBotEnabled={onSetBotEnabled}
                onTestBot={onTestBot}
                onSelectThread={() => undefined}
            />,
        );

        // Switch to Channels tab
        fireEvent.click(screen.getByTestId("bots-tab-channels"));

        // Toggle enabled switch on existing channel
        const enableSwitch = screen.getByRole("switch");
        fireEvent.click(enableSwitch);
        await waitFor(() => {
            expect(onSetBotEnabled).toHaveBeenCalledWith("bot-1", false);
        });

        // Open Add Channel editor and submit a new webhook channel
        fireEvent.click(screen.getByRole("button", { name: /Add Channel/i }));
        const editor = screen.getByTestId("bots-editor-panel");
        fireEvent.change(within(editor).getByPlaceholderText(/Deploy Notifications Webhook/i), {
            target: { value: "Release Hook" },
        });
        fireEvent.change(within(editor).getByPlaceholderText(/hooks\.example\.com/i), {
            target: { value: "https://hooks.example.com/release" },
        });
        fireEvent.click(
            within(editor).getByRole("button", { name: /Create Channel|Create Bot|Save/i }),
        );

        await waitFor(() => {
            expect(onUpsertBot).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: "Release Hook",
                    kind: "webhook",
                    outboundUrl: "https://hooks.example.com/release",
                }),
            );
        });

        // Delete existing bot with inline confirm
        fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));
        fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));
        await waitFor(() => {
            expect(onDeleteBot).toHaveBeenCalledWith("bot-1");
        });
    });

    it("wires independent ComposerPermissionsPopover to .composer-perm-summary with 3-tier DevShell modes and custom highlight", () => {
        const { client, socket } = createWave5Harness({
            globalSettings: {
                defaultApprovalProfile: "workspace-auto",
                defaultExecutionMode: "local-hybrid",
            },
            threadApprovalProfile: "supervised",
            threadExecutionMode: "local-hybrid",
        });
        try {
            render(<App client={client} />);

            // Differs from global default (supervised vs workspace-auto) -> custom highlight class
            const permSummary = screen.getByTestId("composer-perm-summary");
            expect(permSummary).toHaveClass("composer-perm-summary--custom");
            expect(permSummary).toHaveTextContent("Supervised");
            expect(permSummary).toHaveTextContent("Hybrid");

            // Clicking .composer-perm-summary opens ComposerPermissionsPopover, NOT ModelPickerPopover
            fireEvent.click(permSummary);
            const permPopover = screen.getByTestId("composer-perm-popover");
            expect(screen.queryByTestId("model-picker-popover")).not.toBeInTheDocument();

            // Select 3-tier DevShell modes: Full DevShell & Off
            fireEvent.click(within(permPopover).getByRole("radio", { name: "Full DevShell" }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                executionMode: "devshell-strict",
            });

            fireEvent.click(within(permPopover).getByRole("radio", { name: "Off" }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                executionMode: "devshell-disabled",
            });

            // Select Approval profile: Plan
            fireEvent.click(within(permPopover).getByRole("radio", { name: "Plan" }));
            expect(socket.commands).toContainEqual({
                type: "thread.update",
                threadId: "t-main",
                approvalProfile: "plan",
            });

            // Opening ModelPickerPopover closes ComposerPermissionsPopover (mutual exclusion)
            fireEvent.click(
                screen.getByRole("button", { name: "Select model and thinking level" }),
            );
            expect(screen.getByTestId("model-picker-popover")).toBeInTheDocument();
            expect(screen.queryByTestId("composer-perm-popover")).not.toBeInTheDocument();
        } finally {
            client.disconnect();
        }
    });

    it("shows disabled Full DevShell and remote workspace warning in ComposerPermissionsPopover", () => {
        const onChangeMode = vi.fn();
        render(
            <ComposerPermissionsPopover
                open
                approvalProfile="workspace-auto"
                executionMode="devshell-disabled"
                supportsStrictMode={false}
                isRemoteWorkspace
                onClose={() => undefined}
                onChangeApprovalProfile={() => undefined}
                onChangeExecutionMode={onChangeMode}
            />,
        );

        const strictRadio = screen.getByRole("radio", { name: "Full DevShell" });
        expect(strictRadio).toBeDisabled();
        expect(screen.getByTestId("composer-perm-remote-warning")).toHaveTextContent(
            /Remote workspace: DevShell off disables remote file\/shell access/i,
        );
    });

    it("applies GlobalSettings layout attributes, sendShortcut (mod-enter), followUpBehavior (queue), and toolCallVisibility", () => {
        const { client, socket } = createWave5Harness({
            threadRunState: "running",
            globalSettings: {
                chatWidth: "wide",
                wordWrap: false,
                sendShortcut: "mod-enter",
                followUpBehavior: "queue",
                toolCallVisibility: "hideSuccessful",
                autoCompactThresholdPct: 80,
            },
        });
        try {
            const { container } = render(<App client={client} />);

            // Layout data attributes on .workspace-shell
            const shell = container.querySelector(".workspace-shell");
            expect(shell).toHaveAttribute("data-chat-width", "wide");
            expect(shell).toHaveAttribute("data-word-wrap", "off");

            // hideSuccessful hides ds_file_read (completed) while keeping ds_bash_run (failed)
            const workGroup = screen.getByTestId("turn-work-group");
            expect(within(workGroup).getByText("Lint failed")).toBeInTheDocument();
            expect(workGroup.querySelector('[data-tool-name="ds_bash_run"]')).toBeInTheDocument();
            expect(
                workGroup.querySelector('[data-tool-name="ds_file_read"]'),
            ).not.toBeInTheDocument();

            // ThreadDetailsCard receives autoCompactThresholdPct=80 and toolSurfaceStats tooltip
            const detailsCard = screen.getByTestId("thread-details-card");
            const contextMeter = within(detailsCard).getByTestId("details-context-meter");
            expect(contextMeter.getAttribute("title")).toContain("Auto-compact threshold: 80%");
            expect(contextMeter.getAttribute("title")).toContain("Tools: 4 direct · 18 searchable");
            const tick = detailsCard.querySelector<HTMLElement>(".details-context-tick");
            expect(tick?.style.left).toBe("80%");

            // sendShortcut="mod-enter": plain Enter does NOT submit, Ctrl+Enter submits with followUpBehavior="queue"
            const promptInput = screen.getByLabelText("Message prompt");
            fireEvent.change(promptInput, { target: { value: "Queued follow-up" } });
            fireEvent.keyDown(promptInput, { key: "Enter" });
            expect(socket.commands).toHaveLength(0);

            fireEvent.keyDown(promptInput, { key: "Enter", ctrlKey: true });
            expect(socket.commands).toContainEqual({
                type: "thread.send",
                threadId: "t-main",
                message: "Queued follow-up",
                mode: "followUp",
                executionMode: "local-hybrid",
            });
        } finally {
            client.disconnect();
        }
    });

    it("supports zen toolCallVisibility and 3-tier execution modes + globalSettings defaults in NewThreadModal", async () => {
        const { client } = createWave5Harness({
            globalSettings: {
                toolCallVisibility: "zen",
            },
        });
        try {
            render(<App client={client} />);

            // Zen mode hides thinking & tool call work group, keeping user + assistant conversation
            expect(screen.queryByTestId("turn-work-group")).not.toBeInTheDocument();
            expect(screen.getByText("Check build")).toBeInTheDocument();
            expect(screen.getByText("Build finished with lint warnings.")).toBeInTheDocument();
        } finally {
            client.disconnect();
        }

        // NewThreadModal inherits globalSettings defaults (devshell-disabled, full-auto, worktree=true)
        const onSubmit = vi.fn(async () => undefined);
        render(
            <NewThreadModal
                open
                projects={[
                    {
                        id: "proj-1",
                        name: "app-repo",
                        target: { instance: "local", path: "/repo/app" },
                        createdAt: NOW,
                        updatedAt: NOW,
                    },
                ]}
                drivers={[]}
                globalSettings={{
                    ...DEFAULT_GLOBAL_SETTINGS,
                    defaultApprovalProfile: "full-auto",
                    defaultExecutionMode: "devshell-disabled",
                    defaultWorktree: true,
                }}
                onClose={() => undefined}
                onSubmit={onSubmit}
            />,
        );

        expect(screen.getByText("DevShell Off")).toBeInTheDocument();
        expect(screen.getByText(/Default \(Full Auto\)/i)).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Start Session" }));
        await waitFor(() => {
            expect(onSubmit).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: "proj-1",
                    approvalProfile: "full-auto",
                    executionMode: "devshell-disabled",
                    worktree: true,
                }),
            );
        });
    });

    it("renders minimalist Context progress meter with threshold tick, icon-only compact button, and toolSurfaceStats tooltip in ThreadDetailsCard", () => {
        const onCompact = vi.fn();
        render(
            <ThreadDetailsCard
                open
                activeThread={{
                    id: "t-ctx",
                    sid: "s-ctx",
                    path: "/s-ctx/main",
                    title: "Context Check",
                    projectId: "p1",
                    driverInstanceId: "drv-1",
                    driverKind: "native",
                    lifecycle: "alive",
                    runState: "idle",
                    contextWindow: 100_000,
                    latestInputTokens: 70_000,
                    latestCachedTokens: 12_000,
                    latestOutputTokens: 3_000,
                    totalTokens: 85_000,
                    target: { instance: "local", path: "/repo" },
                    createdAt: NOW,
                    updatedAt: NOW,
                    pendingApprovalCount: 0,
                }}
                allThreads={[]}
                drivers={[]}
                turns={[]}
                diffFiles={[]}
                autoCompactThresholdPct={75}
                toolSurfaceStats={{
                    directCount: 3,
                    searchableCount: 24,
                    exposureMode: "deferred-proxy",
                    devshellEnabled: true,
                }}
                onOpenProjectSettings={() => undefined}
                onOpenDiffSheet={() => undefined}
                onOpenSubagentsSheet={() => undefined}
                onRunScript={() => undefined}
                onCompactContext={onCompact}
            />,
        );

        const card = screen.getByTestId("thread-details-card");
        const meter = within(card).getByTestId("details-context-meter");
        expect(meter).toHaveTextContent("82k / 100k");
        expect(meter.getAttribute("title")).toContain(
            "Tools: 3 direct · 24 searchable (deferred-proxy) · DevShell on",
        );
        expect(card.querySelector(".details-context-bar")).not.toBeNull();
        expect(card.querySelector<HTMLElement>(".details-context-tick")?.style.left).toBe("75%");

        // Icon-only compact button (no giant text button)
        const compactBtn = within(card).getByRole("button", { name: "Compact context" });
        expect(compactBtn.textContent?.trim()).toBe("");
        fireEvent.click(compactBtn);
        expect(onCompact).toHaveBeenCalledTimes(1);
    });
});
