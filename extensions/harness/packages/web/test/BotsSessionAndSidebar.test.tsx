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
    type HarnessCommand,
    type JsonValue,
    type ProjectRecord,
    type SessionChannelBinding,
    type ShellSnapshot,
    type ThreadDetailSnapshot,
    type ThreadRecord,
    type TriggerRecord,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { BotsView } from "../src/components/bots/BotsView.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";

const NOW = "2026-12-26T06:00:00.000Z";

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

const SAMPLE_PROJECTS: readonly ProjectRecord[] = [
    {
        id: "proj-1",
        name: "app-repo",
        target: { instance: "local", path: "/repo/app" },
        createdAt: NOW,
        updatedAt: NOW,
    },
];

const SAMPLE_ADAPTERS: readonly BotAdapterDescriptor[] = [
    {
        kind: "telegram",
        label: "Telegram",
        description: "Telegram Bot API connector",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
    },
    {
        kind: "webhook",
        label: "Webhook",
        description: "HTTP webhook connector",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: false,
    },
];

const SAMPLE_CHANNELS: readonly BotStatusEntry[] = [
    {
        config: {
            id: "ch-tg-1",
            name: "Ops Telegram",
            kind: "telegram",
            enabled: true,
            eventSubscriptions: ["turn.completed"],
            createdAt: NOW,
            updatedAt: NOW,
        },
        status: "running",
        connected: true,
    },
    {
        config: {
            id: "ch-hook-1",
            name: "Deploy Webhook",
            kind: "webhook",
            enabled: true,
            outboundUrl: "https://hooks.example.com/deploy",
            eventSubscriptions: ["turn.completed"],
            createdAt: NOW,
            updatedAt: NOW,
        },
        status: "running",
        connected: true,
    },
];

const USER_THREAD: ThreadRecord = {
    id: "t-user-1",
    sid: "s1",
    projectId: "proj-1",
    path: "/s1/main",
    origin: "user",
    lifecycle: "alive",
    runState: "idle",
    driverInstanceId: "drv-native",
    driverKind: "native",
    model: "gpt-5.4",
    executionMode: "local-hybrid",
    approvalProfile: "workspace-auto",
    target: { instance: "local", path: "/repo/app" },
    title: "Feature Work",
    pendingApprovalCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
};

const BOT_THREAD: ThreadRecord = {
    id: "t-bot-1",
    sid: "s2",
    projectId: "proj-1",
    path: "/s2/bot",
    origin: "bot",
    isBot: true,
    botPersona: {
        name: "Release Guard",
        description: "Monitors CI pipelines and sends alerts",
        systemPrompt: "Report failed CI builds concisely.",
        enabled: true,
    },
    lifecycle: "alive",
    runState: "idle",
    driverInstanceId: "drv-native",
    driverKind: "native",
    model: "gpt-5.4",
    executionMode: "local-hybrid",
    approvalProfile: "workspace-auto",
    target: { instance: "local", path: "/repo/app" },
    title: "Release Guard",
    pendingApprovalCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
};

const SAMPLE_TRIGGERS: readonly TriggerRecord[] = [
    {
        id: "trig-cb-1",
        threadId: "t-bot-1",
        label: "GitHub Release Callback",
        enabled: true,
        once: false,
        match: "any",
        matchers: [{ kind: "callback", callbackId: "gh-release" }],
        deliveryMode: "followUp",
        contextMode: "shared",
        prompt: "Summarize the new release tag.",
        callbackId: "gh-release",
        callbackSecret: "RELEASE_SECRET",
        triggerCount: 2,
        lastTriggeredAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
    },
    {
        id: "trig-user-1",
        threadId: "t-user-1",
        label: "Nightly Lint Check",
        enabled: true,
        once: false,
        match: "any",
        matchers: [{ kind: "timer", cron: "0 2 * * *" }],
        deliveryMode: "followUp",
        contextMode: "shared",
        triggerCount: 0,
        nextFireAt: "2026-12-27T02:00:00.000Z",
        createdAt: NOW,
        updatedAt: NOW,
    },
];

const SAMPLE_BINDINGS: readonly SessionChannelBinding[] = [
    {
        id: "bind-1",
        threadId: "t-bot-1",
        channelId: "ch-tg-1",
        label: "Ops Group",
        targetChatId: "-100999",
        inboundEnabled: true,
        outboundEnabled: true,
        replyMode: "fallback",
        createdAt: NOW,
        updatedAt: NOW,
    },
    {
        id: "bind-2",
        threadId: "t-user-1",
        channelId: "ch-hook-1",
        label: "CI Hook",
        inboundEnabled: false,
        outboundEnabled: true,
        replyMode: "explicit_only",
        createdAt: NOW,
        updatedAt: NOW,
    },
];

function createFullHarness(options?: {
    viewportWidth?: number;
    onCommandResult?: (command: HarnessCommand) => JsonValue | undefined;
}) {
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: options?.viewportWidth ?? 1440,
    });

    const shell: ShellSnapshot = {
        eventLogId: "log-bots-v2",
        seq: 10,
        projects: [...SAMPLE_PROJECTS],
        sessions: [
            {
                sid: "s1",
                projectId: "proj-1",
                title: "Feature Work",
                createdAt: NOW,
                updatedAt: NOW,
            },
            {
                sid: "s2",
                projectId: "proj-1",
                title: "Release Guard",
                createdAt: NOW,
                updatedAt: NOW,
            },
        ],
        threads: [USER_THREAD, BOT_THREAD],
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
        globalSettings: DEFAULT_GLOBAL_SETTINGS,
        bots: SAMPLE_CHANNELS,
        botAdapters: SAMPLE_ADAPTERS,
        triggers: SAMPLE_TRIGGERS,
        channelBindings: SAMPLE_BINDINGS,
    };

    const detail: ThreadDetailSnapshot = {
        eventLogId: "log-bots-v2",
        seq: 10,
        thread: USER_THREAD,
        turns: [],
        queuedTurns: [],
        items: [],
        children: [],
        pendingApprovals: [],
        diff: [],
        diffComments: [],
        availableCommands: [],
        triggers: [SAMPLE_TRIGGERS[1]],
        channelBindings: [SAMPLE_BINDINGS[1]],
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
        eventLogId: "log-bots-v2",
        latestSeq: 10,
    });
    socket.emitMessage({ type: "shell_snapshot", snapshot: shell });
    client.selectThread("t-user-1");
    socket.emitMessage({ type: "thread_snapshot", snapshot: detail });

    return { client, socket };
}

describe("Sidebar prominent Open / New Project entry points & bot indicators", () => {
    it("renders both toolbar FolderPlus button and PROJECTS + Project bar, and shows bot badge on bot threads", () => {
        const onOpenNewProject = vi.fn();
        const onCloseMobile = vi.fn();

        render(
            <Sidebar
                connectionState="connected"
                projects={SAMPLE_PROJECTS}
                threads={[USER_THREAD, BOT_THREAD]}
                activeThreadId={USER_THREAD.id}
                botsCount={2}
                runningBotsCount={2}
                botSessionsCount={1}
                pinnedThreadIds={new Set()}
                theme="dark"
                collapsed={false}
                mobileOpen
                onSelectThread={vi.fn()}
                onOpenLaunchpad={vi.fn()}
                onOpenBots={vi.fn()}
                onToggleTheme={vi.fn()}
                onToggleCollapse={vi.fn()}
                onOpenNewThread={vi.fn()}
                onOpenNewProject={onOpenNewProject}
                onOpenProjectSettings={vi.fn()}
                onDeleteProject={vi.fn()}
                onOpenSettings={vi.fn()}
                onTogglePinThread={vi.fn()}
                onRenameThread={vi.fn()}
                onSpawnSubagent={vi.fn()}
                onArchiveThread={vi.fn()}
                onDeleteThread={vi.fn()}
                onCopyPath={vi.fn()}
                onCloseMobile={onCloseMobile}
            />,
        );

        // 1. Search toolbar Open / Add Project icon button
        const iconBtn = screen.getByRole("button", { name: "Open or create project" });
        fireEvent.click(iconBtn);
        expect(onOpenNewProject).toHaveBeenCalledTimes(1);
        expect(onCloseMobile).toHaveBeenCalledTimes(1);

        // 2. Visible PROJECTS header bar with + Project button
        const header = screen.getByTestId("sidebar-projects-header");
        expect(within(header).getByText("PROJECTS")).toBeInTheDocument();
        const addBtn = within(header).getByTestId("sidebar-projects-add-btn");
        fireEvent.click(addBtn);
        expect(onOpenNewProject).toHaveBeenCalledTimes(2);

        // 3. Compact bot badge on bot thread, none on regular user thread
        expect(screen.getByTestId("thread-bot-badge-t-bot-1")).toBeInTheDocument();
        expect(screen.queryByTestId("thread-bot-badge-t-user-1")).not.toBeInTheDocument();

        // 4. Bots nav button shows sessions & active channels cleanly
        const botsBtn = screen.getByTestId("sidebar-bots-btn");
        expect(botsBtn).toHaveTextContent("1 · 2 live");
    });
});

describe("Session-First BotsView: Bot Sessions, Mounted Channels & Triggers", () => {
    it("creates a bot session, edits persona, mounts/removes channels, and creates/manages triggers end-to-end", async () => {
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        const { client, socket } = createFullHarness({
            onCommandResult: (cmd) => {
                if (cmd.type === "thread.create") {
                    return { threadId: "t-bot-new" };
                }
                return { ok: true };
            },
        });

        try {
            render(<App client={client} />);

            // Navigate to Bots Hub (defaults to Bot Sessions tab)
            fireEvent.click(screen.getByTestId("sidebar-bots-btn"));
            const botsView = await screen.findByTestId("bots-view");
            expect(within(botsView).getByTestId("bots-tab-sessions")).toHaveAttribute(
                "aria-selected",
                "true",
            );

            // Create a new Bot Session
            fireEvent.click(within(botsView).getByTestId("new-bot-session-btn"));
            const creator = within(botsView).getByTestId("bot-session-creator");
            fireEvent.change(within(creator).getByPlaceholderText(/Release Monitor Bot/i), {
                target: { value: "Pager Bot" },
            });
            fireEvent.change(within(creator).getByPlaceholderText(/Watches CI runs/i), {
                target: { value: "On-call triage assistant" },
            });
            fireEvent.change(within(creator).getByPlaceholderText(/autonomous assistant/i), {
                target: { value: "Always summarize root cause first." },
            });
            fireEvent.click(within(creator).getByRole("button", { name: "Create Bot Session" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "thread.create",
                        projectId: "proj-1",
                        title: "Pager Bot",
                        origin: "bot",
                        isBot: true,
                        botPersona: {
                            name: "Pager Bot",
                            description: "On-call triage assistant",
                            systemPrompt: "Always summarize root cause first.",
                            enabled: true,
                        },
                    }),
                );
            });

            // Expand existing Release Guard bot session
            const card = within(botsView).getByTestId("bot-session-card-t-bot-1");
            expect(within(card).getByText("Telegram")).toBeInTheDocument();
            expect(within(card).getByText("1 trigger")).toBeInTheDocument();
            fireEvent.click(within(card).getByTestId("bot-session-toggle-t-bot-1"));

            const detail = within(card).getByTestId("bot-session-detail-t-bot-1");

            // 1. Update persona & prompt
            const promptTextarea = within(detail).getByDisplayValue(
                "Report failed CI builds concisely.",
            );
            fireEvent.change(promptTextarea, {
                target: { value: "Report failed CI builds with commit hash." },
            });
            fireEvent.click(within(detail).getByRole("button", { name: "Save Persona" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "thread.update",
                        threadId: "t-bot-1",
                        isBot: true,
                        botPersona: expect.objectContaining({
                            name: "Release Guard",
                            systemPrompt: "Report failed CI builds with commit hash.",
                            enabled: true,
                        }),
                    }),
                );
            });

            // 2. Mount an additional channel onto Release Guard
            fireEvent.click(within(detail).getByTestId("mount-channel-btn-t-bot-1"));
            const mountForm = within(detail).getByTestId("mount-channel-form-t-bot-1");
            fireEvent.change(within(mountForm).getByPlaceholderText("e.g. Ops Group"), {
                target: { value: "Release Room" },
            });
            fireEvent.change(within(mountForm).getByPlaceholderText("-100123456 or ops"), {
                target: { value: "-100777" },
            });
            fireEvent.click(within(mountForm).getByRole("button", { name: "Save Binding" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "channel_binding.upsert",
                        threadId: "t-bot-1",
                        channelId: "ch-tg-1",
                        label: "Release Room",
                        targetChatId: "-100777",
                        inboundEnabled: true,
                        outboundEnabled: true,
                        replyMode: "fallback",
                    }),
                );
            });

            // Remove existing binding
            fireEvent.click(
                within(detail).getByRole("button", { name: "Remove binding Ops Group" }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "channel_binding.delete",
                    bindingId: "bind-1",
                });
            });

            // 3. Callback trigger URL + curl copy, Fire Now, Toggle, and Delete
            const cbRow = within(detail).getByTestId("trigger-row-trig-cb-1");
            expect(within(cbRow).getByTestId("trigger-callback-url-trig-cb-1")).toHaveTextContent(
                "/api/callbacks/gh-release",
            );
            fireEvent.click(within(cbRow).getByTestId("copy-callback-url-trig-cb-1"));
            await waitFor(() => {
                expect(writeText).toHaveBeenCalledWith(
                    expect.stringContaining("/api/callbacks/gh-release"),
                );
            });

            fireEvent.click(within(cbRow).getByTestId("copy-callback-curl-trig-cb-1"));
            await waitFor(() => {
                expect(writeText).toHaveBeenLastCalledWith(
                    expect.stringContaining('-H "X-Harness-Secret: <secret>"'),
                );
            });

            fireEvent.click(within(cbRow).getByTestId("fire-trigger-trig-cb-1"));
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "trigger.fire",
                    triggerId: "trig-cb-1",
                });
            });

            fireEvent.click(
                within(cbRow).getByRole("switch", {
                    name: "Toggle trigger GitHub Release Callback",
                }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "trigger.set_enabled",
                    triggerId: "trig-cb-1",
                    enabled: false,
                });
            });

            // Add a new One-shot Timer trigger
            fireEvent.click(within(detail).getByTestId("add-trigger-btn-t-bot-1"));
            const trigForm = within(detail).getByTestId("add-trigger-form-t-bot-1");
            fireEvent.click(within(trigForm).getByRole("button", { name: "One-shot Timer" }));
            fireEvent.change(within(trigForm).getByLabelText(/Label/i), {
                target: { value: "Followup in 10m" },
            });
            fireEvent.change(within(trigForm).getByLabelText("Timer delay amount"), {
                target: { value: "10" },
            });
            fireEvent.click(within(trigForm).getByRole("button", { name: "Create Trigger" }));

            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "trigger.upsert",
                        threadId: "t-bot-1",
                        label: "Followup in 10m",
                        once: true,
                        matchers: [{ kind: "timer", afterMs: 600_000 }],
                    }),
                );
            });
        } finally {
            client.disconnect();
        }
    });

    it("provides a Configure Channels CTA in Bot Sessions when no channels exist", () => {
        render(
            <BotsView
                bots={[]}
                botAdapters={SAMPLE_ADAPTERS}
                projects={SAMPLE_PROJECTS}
                drivers={[]}
                botThreads={[BOT_THREAD]}
                allThreads={[BOT_THREAD]}
                onUpsertBot={vi.fn(async () => undefined)}
                onDeleteBot={vi.fn(async () => undefined)}
                onSetBotEnabled={vi.fn(async () => undefined)}
                onTestBot={vi.fn(async () => ({ ok: true }))}
                onSelectThread={vi.fn()}
            />,
        );

        const banner = screen.getByTestId("bots-no-channels-cta");
        fireEvent.click(within(banner).getByRole("button", { name: "Configure Channels" }));
        expect(screen.getByTestId("bots-tab-channels")).toHaveAttribute("aria-selected", "true");
    });
});

describe("ThreadDetailsCard Automation & Channels Integration", () => {
    it("displays active thread triggers & bound channels, supports inline trigger actions, promote to bot, and manage in bots", async () => {
        const { client, socket } = createFullHarness();
        try {
            render(<App client={client} />);

            const detailsCard = screen.getByTestId("thread-details-card");
            const section = within(detailsCard).getByTestId("details-automation-section");

            // Bound channel pill & active trigger visible
            expect(within(section).getByTestId("details-bound-channels")).toHaveTextContent(
                "CI Hook",
            );
            const trigRow = within(section).getByTestId("details-trigger-trig-user-1");
            expect(trigRow).toHaveTextContent("Nightly Lint Check");
            expect(trigRow).toHaveTextContent("Cron");

            // Toggle, Fire, and Delete right from ThreadDetailsCard
            fireEvent.click(
                within(trigRow).getByRole("switch", { name: "Toggle trigger Nightly Lint Check" }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "trigger.set_enabled",
                    triggerId: "trig-user-1",
                    enabled: false,
                });
            });

            fireEvent.click(
                within(trigRow).getByRole("button", { name: "Fire trigger Nightly Lint Check" }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "trigger.fire",
                    triggerId: "trig-user-1",
                });
            });

            fireEvent.click(
                within(trigRow).getByRole("button", { name: "Delete trigger Nightly Lint Check" }),
            );
            await waitFor(() => {
                expect(socket.commands).toContainEqual({
                    type: "trigger.delete",
                    triggerId: "trig-user-1",
                });
            });

            // Promote to Bot Session sends thread.update with isBot: true
            fireEvent.click(within(section).getByTestId("details-promote-bot-btn"));
            await waitFor(() => {
                expect(socket.commands).toContainEqual(
                    expect.objectContaining({
                        type: "thread.update",
                        threadId: "t-user-1",
                        isBot: true,
                        botPersona: expect.objectContaining({
                            name: "Feature Work",
                            enabled: true,
                        }),
                    }),
                );
            });

            // Manage in Bots jumps straight to BotsView with this thread expanded
            fireEvent.click(within(section).getByTestId("details-manage-bots-btn"));
            const botsView = await screen.findByTestId("bots-view");
            expect(within(botsView).getByTestId("bot-session-detail-t-user-1")).toBeInTheDocument();
        } finally {
            client.disconnect();
        }
    });
});
