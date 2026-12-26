import {
    HarnessClient,
    type FetchLike,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    HARNESS_PROTOCOL_VERSION,
    type BotAdapterDescriptor,
    type BotStatusEntry,
    type DriverStatusEntry,
    type ProjectRecord,
    type ShellSnapshot,
    type ThreadRecord,
    type UserQuestionRecord,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { BotsView } from "../src/components/bots/BotsView.js";
import { ChatView } from "../src/components/chat/ChatView.js";
import { ThreadDetailsCard } from "../src/components/inspector/ThreadDetailsCard.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";

const NOW = "2026-12-26T03:45:00.000Z";

const WAVE6_ADAPTERS: readonly BotAdapterDescriptor[] = [
    {
        kind: "webhook",
        label: "Webhook",
        description: "HTTP inbound & outbound webhook adapter with shared secret verification",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "outboundUrl",
                label: "Outbound URL",
                placeholder: "https://example.com/harness-webhook",
            },
            {
                key: "secretRef",
                label: "Secret (env var or value)",
                placeholder: "HARNESS_WEBHOOK_SECRET",
                secret: true,
                required: true,
            },
        ],
    },
    {
        kind: "telegram",
        label: "Telegram Bot",
        description: "Telegram Bot API long-polling adapter with inline approval buttons",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "botTokenRef",
                label: "Bot Token (env var)",
                placeholder: "TELEGRAM_BOT_TOKEN",
                secret: true,
                required: true,
            },
            {
                key: "apiBaseUrl",
                label: "API Base URL",
                placeholder: "https://api.telegram.org",
            },
            {
                key: "allowedChatIds",
                label: "Allowed Chat IDs",
                placeholder: "123456789,-100987654321",
            },
        ],
    },
    {
        kind: "discord",
        label: "Discord Bot",
        description: "Discord Gateway / interactions adapter slot",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "botTokenRef",
                label: "Bot Token (env var)",
                placeholder: "DISCORD_BOT_TOKEN",
                secret: true,
                required: true,
            },
        ],
    },
];

const SAMPLE_PROJECTS: readonly ProjectRecord[] = [
    {
        id: "proj-1",
        name: "app-repo",
        target: { instance: "local", path: "/repo/app" },
        createdAt: NOW,
        updatedAt: NOW,
    },
];

const WEBHOOK_BOT_WITH_DELIVERIES: readonly BotStatusEntry[] = [
    {
        config: {
            id: "bot-hook-1",
            name: "Ops Webhook",
            kind: "webhook",
            enabled: true,
            defaultProjectId: "proj-1",
            outboundUrl: "https://hooks.example.com/ops",
            secretRef: "HARNESS_WEBHOOK_SECRET",
            eventSubscriptions: ["turn.completed", "approval.requested"],
            createdAt: NOW,
            updatedAt: NOW,
        },
        status: "running",
        connected: true,
        messagesIn: 2,
        messagesOut: 3,
        lastActivityAt: NOW,
        recentDeliveries: [
            {
                timestamp: "2026-12-26T03:44:00.000Z",
                direction: "in",
                ok: true,
                statusCode: 200,
                summary: "Inbound command from chat ops",
            },
            {
                timestamp: "2026-12-26T03:43:00.000Z",
                direction: "out",
                ok: false,
                statusCode: 502,
                summary: "Outbound delivery failed: Bad Gateway",
            },
            {
                timestamp: "2026-12-26T03:42:00.000Z",
                direction: "out",
                ok: true,
                statusCode: 200,
                summary: "Delivered turn.completed summary",
            },
            {
                timestamp: "2026-12-26T03:41:00.000Z",
                direction: "in",
                ok: true,
                statusCode: 202,
                summary: "Queued follow-up message",
            },
        ],
    },
];

describe("Wave 6 Web Upgrade: BotsView UX Polish", () => {
    it("renders deduplicated webhook form fields (one outbound URL, one secret) and inbound endpoint preview", () => {
        render(
            <BotsView
                bots={[]}
                botAdapters={WAVE6_ADAPTERS}
                projects={SAMPLE_PROJECTS}
                drivers={[]}
                botThreads={[]}
                onUpsertBot={vi.fn(async () => undefined)}
                onDeleteBot={vi.fn(async () => undefined)}
                onSetBotEnabled={vi.fn(async () => undefined)}
                onTestBot={vi.fn(async () => ({ ok: true }))}
                onSelectThread={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByTestId("bots-tab-channels"));
        fireEvent.click(screen.getByRole("button", { name: /Add Channel/i }));
        const editor = screen.getByTestId("bots-editor-panel");

        // Strictly ONE Outbound URL input and ONE Shared Secret input (no duplicate adapter.configFields)
        const outboundInputs = within(editor).getAllByLabelText(/Outbound.*URL/i);
        expect(outboundInputs).toHaveLength(1);

        const secretInputs = within(editor).getAllByLabelText(/Secret/i);
        expect(secretInputs).toHaveLength(1);

        const chatIdInputs = within(editor).getAllByLabelText(/Allowed Chat IDs/i);
        expect(chatIdInputs).toHaveLength(1);

        // No redundant "Webhook Settings" duplicate section
        expect(within(editor).queryByText("Webhook Settings")).not.toBeInTheDocument();

        // Shows inbound webhook endpoint preview with /api/webhooks/<bot-id>
        const endpointPreview = within(editor).getByTestId("webhook-endpoint-preview");
        expect(within(endpointPreview).getByTestId("webhook-inbound-url")).toHaveTextContent(
            "/api/webhooks/<bot-id>",
        );
        expect(
            within(endpointPreview).getByRole("button", { name: /Copy URL/i }),
        ).toBeInTheDocument();
        expect(
            within(endpointPreview).getByRole("button", { name: /Copy curl/i }),
        ).toBeInTheDocument();
    });

    it("renders inbound URL copy, Copy curl, and Recent Deliveries log on configured webhook bot cards", async () => {
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        render(
            <BotsView
                bots={WEBHOOK_BOT_WITH_DELIVERIES}
                botAdapters={WAVE6_ADAPTERS}
                projects={SAMPLE_PROJECTS}
                drivers={[]}
                botThreads={[]}
                onUpsertBot={vi.fn(async () => undefined)}
                onDeleteBot={vi.fn(async () => undefined)}
                onSetBotEnabled={vi.fn(async () => undefined)}
                onTestBot={vi.fn(async () => ({ ok: true }))}
                onSelectThread={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByTestId("bots-tab-channels"));
        const card = screen.getByTestId("bot-card-bot-hook-1");

        // Inbound URL box with dynamic origin + /api/webhooks/bot-hook-1
        const endpointBox = within(card).getByTestId("webhook-endpoint-bot-hook-1");
        const urlEl = within(endpointBox).getByTestId("webhook-inbound-url");
        expect(urlEl.textContent).toContain("/api/webhooks/bot-hook-1");

        // One-click Copy URL -> writes inbound URL and shows Copied! confirmation
        fireEvent.click(within(endpointBox).getByRole("button", { name: /Copy URL/i }));
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(urlEl.textContent);
            expect(
                within(endpointBox).getByRole("button", { name: /Copied!/i }),
            ).toBeInTheDocument();
        });

        // One-click Copy curl -> writes ready-to-run curl command
        fireEvent.click(within(endpointBox).getByRole("button", { name: /Copy curl/i }));
        await waitFor(() => {
            expect(writeText).toHaveBeenLastCalledWith(
                expect.stringContaining(`curl -X POST "${urlEl.textContent}"`),
            );
            expect(writeText).toHaveBeenLastCalledWith(
                expect.stringContaining('-H "X-Harness-Secret: <secret>"'),
            );
        });

        // Recent Deliveries section shows count, compact 3-row view, direction, status code & summary
        const deliveries = within(card).getByTestId("bot-deliveries-bot-hook-1");
        expect(deliveries).toHaveTextContent("Recent Deliveries (4)");
        expect(within(deliveries).getAllByTestId("bot-delivery-row")).toHaveLength(3);
        expect(deliveries).toHaveTextContent("IN");
        expect(deliveries).toHaveTextContent("OUT");
        expect(deliveries).toHaveTextContent("502");
        expect(deliveries).toHaveTextContent("Inbound command from chat ops");
        expect(deliveries).toHaveTextContent("Outbound delivery failed: Bad Gateway");

        // Expanding shows all 4 rows
        fireEvent.click(within(deliveries).getByRole("button", { name: /Show all 4/i }));
        expect(within(deliveries).getAllByTestId("bot-delivery-row")).toHaveLength(4);
        expect(deliveries).toHaveTextContent("Queued follow-up message");
    });

    it("renders Telegram adapter as Ready and opens clean Telegram form without webhook-only fields", async () => {
        const onUpsertBot = vi.fn(async () => undefined);

        render(
            <BotsView
                bots={[]}
                botAdapters={WAVE6_ADAPTERS}
                projects={SAMPLE_PROJECTS}
                drivers={[]}
                botThreads={[]}
                onUpsertBot={onUpsertBot}
                onDeleteBot={vi.fn(async () => undefined)}
                onSetBotEnabled={vi.fn(async () => undefined)}
                onTestBot={vi.fn(async () => ({ ok: true }))}
                onSelectThread={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByTestId("bots-tab-channels"));
        const telegramCard = screen.getByTestId("bot-adapter-telegram");
        expect(within(telegramCard).getByText("Ready")).toBeInTheDocument();
        expect(within(telegramCard).getByText("Inbound")).toBeInTheDocument();
        expect(within(telegramCard).getByText("Outbound")).toBeInTheDocument();
        expect(within(telegramCard).getByText("Approvals")).toBeInTheDocument();

        // Click + Configure on Telegram adapter
        fireEvent.click(within(telegramCard).getByRole("button", { name: /Configure/i }));
        const editor = screen.getByTestId("bots-editor-panel");

        // Telegram Settings present, NO webhook-only fields or duplicate Allowed Chat IDs
        expect(within(editor).getByTestId("telegram-settings-section")).toBeInTheDocument();
        expect(within(editor).getByLabelText(/Bot Token/i)).toBeInTheDocument();
        expect(within(editor).getByLabelText(/API Base URL/i)).toBeInTheDocument();
        expect(within(editor).getAllByLabelText(/Allowed Chat IDs/i)).toHaveLength(1);
        expect(within(editor).getByText(/@userinfobot/i)).toBeInTheDocument();

        expect(within(editor).queryByLabelText(/Outbound Webhook URL/i)).not.toBeInTheDocument();
        expect(within(editor).queryByLabelText(/Shared Secret/i)).not.toBeInTheDocument();
        expect(within(editor).queryByLabelText(/Secret Ref/i)).not.toBeInTheDocument();
        expect(within(editor).queryByTestId("webhook-endpoint-preview")).not.toBeInTheDocument();

        // Fill and submit Telegram bot -> saves config.botTokenRef and config.apiBaseUrl cleanly
        fireEvent.change(within(editor).getByLabelText(/^Name$/i), {
            target: { value: "Ops Telegram" },
        });
        fireEvent.change(within(editor).getByLabelText(/Bot Token/i), {
            target: { value: "TELEGRAM_BOT_TOKEN" },
        });
        fireEvent.change(within(editor).getByLabelText(/API Base URL/i), {
            target: { value: "https://tg-proxy.example.com" },
        });
        fireEvent.change(within(editor).getByLabelText(/Allowed Chat IDs/i), {
            target: { value: "123456789, -100999" },
        });
        fireEvent.click(within(editor).getByRole("button", { name: /Create Channel|Create Bot/i }));

        await waitFor(() => {
            expect(onUpsertBot).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: "Ops Telegram",
                    kind: "telegram",
                    allowedChatIds: ["123456789", "-100999"],
                    config: {
                        botTokenRef: "TELEGRAM_BOT_TOKEN",
                        apiBaseUrl: "https://tg-proxy.example.com",
                    },
                }),
            );
        });
    });
});

class FakeWave7Socket implements WebSocketLike {
    readyState = 1;
    readonly sent: WsClientMessage[] = [];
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
        this.sent.push(JSON.parse(data) as WsClientMessage);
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

const AGY_DRIVER: DriverStatusEntry = {
    config: {
        id: "agy-acp",
        name: "Antigravity (agy)",
        driver: "acp",
        enabled: true,
        command: "agy",
        defaultApprovalProfile: "supervised",
        defaultExecutionMode: "local-hybrid",
    },
    available: true,
    capabilities: {
        streaming: true,
        steer: true,
        attachments: true,
        reasoningEffort: true,
        rollbackConversation: false,
        disableBuiltinTools: true,
    },
    models: [
        {
            id: "gemini-neon",
            label: "Gemini Neon",
            isDefault: true,
            contextWindow: 1_000_000,
        },
    ],
};

const AGY_NO_MODELS_DRIVER: DriverStatusEntry = {
    ...AGY_DRIVER,
    config: {
        ...AGY_DRIVER.config,
        id: "agy-acp-plain",
        name: "Antigravity (agy)",
    },
    models: [],
};

const AGY_THREAD: ThreadRecord = {
    id: "t-agy-1",
    projectId: "proj-1",
    sid: "s-agy-1",
    path: "/s-agy-1/main",
    title: "Neon Perf Pass",
    origin: "user",
    driverInstanceId: "agy-acp",
    driverKind: "acp",
    model: "gemini-neon",
    target: { instance: "local", path: "/repo/app" },
    lifecycle: "alive",
    runState: "idle",
    approvalProfile: "supervised",
    executionMode: "local-hybrid",
    pendingApprovalCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
};

const AGY_PLAIN_THREAD: ThreadRecord = {
    ...AGY_THREAD,
    id: "t-agy-2",
    sid: "s-agy-2",
    path: "/s-agy-2/main",
    title: "Antigravity Fallback",
    driverInstanceId: "agy-acp-plain",
    model: undefined,
};

function createWave7AppHarness(viewportWidth = 1440) {
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: viewportWidth,
    });
    const socket = new FakeWave7Socket();
    const mockFetch: FetchLike = async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({}),
        text: async () => "{}",
    });
    const client = new HarnessClient({
        baseUrl: "http://127.0.0.1:4200",
        webSocketFactory: () => socket,
        fetch: mockFetch,
    });
    const shell: ShellSnapshot = {
        eventLogId: "log-w7",
        seq: 1,
        controlConnected: true,
        globalSettings: DEFAULT_GLOBAL_SETTINGS,
        projects: [...SAMPLE_PROJECTS],
        sessions: [],
        threads: [AGY_THREAD],
        drivers: [AGY_DRIVER],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [],
        bots: [],
        botAdapters: [],
        memories: [],
        schedules: [],
        pendingApprovals: [],
        favoriteModels: [],
        skills: [],
    };
    client.connect();
    socket.emitOpen();
    socket.emitMessage({
        type: "hello_ok",
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        eventLogId: "log-w7",
        latestSeq: 1,
    });
    socket.emitMessage({
        type: "shell_snapshot",
        snapshot: shell,
    });
    return { client, socket };
}

describe("Wave 7: Deep Performance & Micro-UX Polish", () => {
    it("renders friendly model/driver labels in Sidebar instead of raw ACP", () => {
        render(
            <Sidebar
                connectionState="connected"
                projects={SAMPLE_PROJECTS}
                threads={[AGY_THREAD, AGY_PLAIN_THREAD]}
                drivers={[AGY_DRIVER, AGY_NO_MODELS_DRIVER]}
                activeThreadId={AGY_THREAD.id}
                pinnedThreadIds={new Set()}
                theme="dark"
                collapsed={false}
                mobileOpen={false}
                onSelectThread={vi.fn()}
                onOpenLaunchpad={vi.fn()}
                onToggleTheme={vi.fn()}
                onToggleCollapse={vi.fn()}
                onOpenNewThread={vi.fn()}
                onOpenNewProject={vi.fn()}
                onOpenProjectSettings={vi.fn()}
                onDeleteProject={vi.fn()}
                onOpenSettings={vi.fn()}
                onTogglePinThread={vi.fn()}
                onRenameThread={vi.fn()}
                onSpawnSubagent={vi.fn()}
                onArchiveThread={vi.fn()}
                onDeleteThread={vi.fn()}
                onCopyPath={vi.fn()}
                onCloseMobile={vi.fn()}
            />,
        );

        expect(screen.getByText("Gemini Neon")).toBeInTheDocument();
        expect(screen.getByText("Antigravity (agy)")).toBeInTheDocument();
        expect(screen.queryByText("ACP")).not.toBeInTheDocument();
    });

    it("renders compact Progressive (proxy) and Progressive (list) labels in Context Breakdown", () => {
        const { rerender } = render(
            <ThreadDetailsCard
                open
                activeThread={AGY_THREAD}
                activeProject={SAMPLE_PROJECTS[0]}
                allThreads={[AGY_THREAD]}
                drivers={[AGY_DRIVER]}
                turns={[]}
                diffFiles={[]}
                toolSurfaceStats={{
                    exposureMode: "deferred-proxy",
                    directCount: 8,
                    searchableCount: 42,
                    devshellEnabled: true,
                }}
                onOpenProjectSettings={vi.fn()}
                onOpenDiffSheet={vi.fn()}
                onOpenSubagentsSheet={vi.fn()}
                onRunScript={vi.fn()}
                onCompactContext={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: "Toggle context breakdown" }));
        const breakdown = screen.getByTestId("details-context-breakdown");
        expect(within(breakdown).getByText("Progressive (proxy)")).toBeInTheDocument();
        expect(within(breakdown).queryByText(/deferred-proxy/i)).not.toBeInTheDocument();

        rerender(
            <ThreadDetailsCard
                open
                activeThread={AGY_THREAD}
                activeProject={SAMPLE_PROJECTS[0]}
                allThreads={[AGY_THREAD]}
                drivers={[AGY_DRIVER]}
                turns={[]}
                diffFiles={[]}
                toolSurfaceStats={{
                    exposureMode: "deferred",
                    directCount: 8,
                    searchableCount: 42,
                    devshellEnabled: true,
                }}
                onOpenProjectSettings={vi.fn()}
                onOpenDiffSheet={vi.fn()}
                onOpenSubagentsSheet={vi.fn()}
                onRunScript={vi.fn()}
                onCompactContext={vi.fn()}
            />,
        );

        expect(
            within(screen.getByTestId("details-context-breakdown")).getByText("Progressive (list)"),
        ).toBeInTheDocument();
    });

    it("closes ThreadDetailsCard when InboxPopover opens and shows reconnecting top status pill", () => {
        const onCloseDetails = vi.fn();
        const onToggleDetails = vi.fn();
        const onResync = vi.fn();

        const { rerender } = render(
            <ChatView
                connectionState="reconnecting"
                activeThread={AGY_THREAD}
                activeProject={SAMPLE_PROJECTS[0]}
                projects={SAMPLE_PROJECTS}
                allThreads={[AGY_THREAD]}
                drivers={[AGY_DRIVER]}
                instances={[{ name: "local", ready: true, kind: "local" }]}
                favoriteModels={[]}
                skills={[]}
                pendingApprovals={[]}
                diffFiles={[]}
                sidebarCollapsed={false}
                detailsOpen
                terminalOpen={false}
                sheetOpen={false}
                findOpen={false}
                onCloseFind={vi.fn()}
                onSelectThread={vi.fn()}
                onSendMessage={vi.fn()}
                onLaunchpadSend={vi.fn()}
                onOpenScratchSession={vi.fn()}
                onAbortThread={vi.fn()}
                onRollbackTurn={vi.fn()}
                onCompactThread={vi.fn()}
                onClearThread={vi.fn()}
                onForkThread={vi.fn()}
                onSelectModel={vi.fn()}
                onToggleFavoriteModel={vi.fn()}
                onRefreshDriverModels={vi.fn()}
                onRefreshDriverUsage={vi.fn(async () => undefined)}
                onChangeReasoningEffort={vi.fn()}
                onChangeApprovalProfile={vi.fn()}
                onChangeExecutionMode={vi.fn()}
                onSteerQueuedTurn={vi.fn()}
                onEditQueuedTurn={vi.fn()}
                onCancelQueuedTurn={vi.fn()}
                onResolveApproval={vi.fn(async () => undefined)}
                onSearchWorkspaceFiles={vi.fn(async () => [])}
                onUploadAttachment={vi.fn(async () => ({
                    id: "att-1",
                    name: "a.txt",
                    mimeType: "text/plain",
                    sizeBytes: 1,
                }))}
                onRunTerminalCommand={vi.fn(async () => ({
                    stdout: "",
                    stderr: "",
                    exitCode: 0,
                    cwd: "/repo/app",
                    durationMs: 1,
                }))}
                onRunScript={vi.fn()}
                onConsumePendingScript={vi.fn()}
                onSwitchBranch={vi.fn(async () => undefined)}
                onRefreshVcs={vi.fn()}
                onSwitchInstance={vi.fn()}
                onToggleWorktree={vi.fn()}
                onOpenFile={vi.fn()}
                onRunCommand={vi.fn()}
                onResync={onResync}
                onApplyToken={vi.fn()}
                onClearToken={vi.fn()}
                onOpenSpawnModal={vi.fn()}
                onOpenNewProject={vi.fn()}
                onOpenProjectSettings={vi.fn()}
                onOpenSettings={vi.fn()}
                onOpenCommandPalette={vi.fn()}
                onToggleSidebarCollapse={vi.fn()}
                onToggleDetails={onToggleDetails}
                onCloseDetails={onCloseDetails}
                onToggleTerminal={vi.fn()}
                onToggleSheet={vi.fn()}
                onOpenDiffSheet={vi.fn()}
                onOpenSubagentsSheet={vi.fn()}
                onToggleMobileSidebar={vi.fn()}
                onCopyPath={vi.fn()}
            />,
        );

        // Top connection pill appears on reconnecting state
        const pill = screen.getByTestId("connection-status-pill");
        expect(pill).toHaveTextContent("Reconnecting...");
        fireEvent.click(pill);
        expect(onResync).toHaveBeenCalledTimes(1);

        // ThreadDetailsCard is initially open; clicking Inbox trigger closes details cleanly
        expect(screen.getByTestId("thread-details-card")).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("inbox-popover-trigger"));
        expect(onCloseDetails).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("inbox-popover")).toBeInTheDocument();

        // Simulate parent closing details and then re-opening details -> Inbox closes
        rerender(
            <ChatView
                connectionState="connected"
                activeThread={AGY_THREAD}
                activeProject={SAMPLE_PROJECTS[0]}
                projects={SAMPLE_PROJECTS}
                allThreads={[AGY_THREAD]}
                drivers={[AGY_DRIVER]}
                instances={[{ name: "local", ready: true, kind: "local" }]}
                favoriteModels={[]}
                skills={[]}
                pendingApprovals={[]}
                diffFiles={[]}
                sidebarCollapsed={false}
                detailsOpen={false}
                terminalOpen={false}
                sheetOpen={false}
                findOpen={false}
                onCloseFind={vi.fn()}
                onSelectThread={vi.fn()}
                onSendMessage={vi.fn()}
                onLaunchpadSend={vi.fn()}
                onOpenScratchSession={vi.fn()}
                onAbortThread={vi.fn()}
                onRollbackTurn={vi.fn()}
                onCompactThread={vi.fn()}
                onClearThread={vi.fn()}
                onForkThread={vi.fn()}
                onSelectModel={vi.fn()}
                onToggleFavoriteModel={vi.fn()}
                onRefreshDriverModels={vi.fn()}
                onRefreshDriverUsage={vi.fn(async () => undefined)}
                onChangeReasoningEffort={vi.fn()}
                onChangeApprovalProfile={vi.fn()}
                onChangeExecutionMode={vi.fn()}
                onSteerQueuedTurn={vi.fn()}
                onEditQueuedTurn={vi.fn()}
                onCancelQueuedTurn={vi.fn()}
                onResolveApproval={vi.fn(async () => undefined)}
                onSearchWorkspaceFiles={vi.fn(async () => [])}
                onUploadAttachment={vi.fn(async () => ({
                    id: "att-1",
                    name: "a.txt",
                    mimeType: "text/plain",
                    sizeBytes: 1,
                }))}
                onRunTerminalCommand={vi.fn(async () => ({
                    stdout: "",
                    stderr: "",
                    exitCode: 0,
                    cwd: "/repo/app",
                    durationMs: 1,
                }))}
                onRunScript={vi.fn()}
                onConsumePendingScript={vi.fn()}
                onSwitchBranch={vi.fn(async () => undefined)}
                onRefreshVcs={vi.fn()}
                onSwitchInstance={vi.fn()}
                onToggleWorktree={vi.fn()}
                onOpenFile={vi.fn()}
                onRunCommand={vi.fn()}
                onResync={onResync}
                onApplyToken={vi.fn()}
                onClearToken={vi.fn()}
                onOpenSpawnModal={vi.fn()}
                onOpenNewProject={vi.fn()}
                onOpenProjectSettings={vi.fn()}
                onOpenSettings={vi.fn()}
                onOpenCommandPalette={vi.fn()}
                onToggleSidebarCollapse={vi.fn()}
                onToggleDetails={onToggleDetails}
                onCloseDetails={onCloseDetails}
                onToggleTerminal={vi.fn()}
                onToggleSheet={vi.fn()}
                onOpenDiffSheet={vi.fn()}
                onOpenSubagentsSheet={vi.fn()}
                onToggleMobileSidebar={vi.fn()}
                onCopyPath={vi.fn()}
            />,
        );

        expect(screen.queryByTestId("connection-status-pill")).not.toBeInTheDocument();
        expect(screen.queryByTestId("thread-details-card")).not.toBeInTheDocument();
        expect(screen.getByTestId("inbox-popover")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Toggle thread details" }));
        expect(onToggleDetails).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId("inbox-popover")).not.toBeInTheDocument();
    });

    it("opens ShortcutsModal via Ctrl+/ and Command Palette and closes on Escape", async () => {
        const { client } = createWave7AppHarness();
        try {
            render(<App client={client} />);

            // Open via Ctrl+/
            fireEvent.keyDown(window, { key: "/", ctrlKey: true });
            const modal = await screen.findByTestId("shortcuts-modal");
            expect(within(modal).getByText("Navigation")).toBeInTheDocument();
            expect(within(modal).getByText("Composer")).toBeInTheDocument();
            expect(within(modal).getByText("Panels")).toBeInTheDocument();
            expect(within(modal).getByText("Command Palette")).toBeInTheDocument();

            // Close via Escape
            fireEvent.keyDown(window, { key: "Escape" });
            await waitFor(() => {
                expect(screen.queryByTestId("shortcuts-modal")).not.toBeInTheDocument();
            });

            // Also open via Command Palette Quick Action
            fireEvent.keyDown(window, { key: "k", ctrlKey: true });
            const palette = await screen.findByTestId("command-palette");
            const input = within(palette).getByLabelText("Search commands, projects, and sessions");
            fireEvent.change(input, { target: { value: "Keyboard Shortcuts" } });
            fireEvent.click(within(palette).getByText("Keyboard Shortcuts"));

            expect(await screen.findByTestId("shortcuts-modal")).toBeInTheDocument();
            act(() => {
                fireEvent.keyDown(window, { key: "Escape" });
            });
            await waitFor(() => {
                expect(screen.queryByTestId("shortcuts-modal")).not.toBeInTheDocument();
            });
        } finally {
            client.disconnect();
        }
    });

    it("supports mobile edge swipe gesture to open and close sidebar while ignoring code blocks", () => {
        const { client } = createWave7AppHarness(375);
        try {
            const { container } = render(<App client={client} />);
            const shell = container.querySelector(".workspace-shell") as HTMLElement;
            expect(shell).not.toBeNull();
            expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();

            // Edge right swipe opens mobile sidebar
            fireEvent.touchStart(shell, { touches: [{ clientX: 12, clientY: 180 }] });
            fireEvent.touchEnd(shell, { changedTouches: [{ clientX: 110, clientY: 184 }] });
            expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();

            // Left swipe closes mobile sidebar
            fireEvent.touchStart(shell, { touches: [{ clientX: 200, clientY: 180 }] });
            fireEvent.touchEnd(shell, { changedTouches: [{ clientX: 100, clientY: 182 }] });
            expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();

            // Touch starting inside <pre> is ignored
            const pre = document.createElement("pre");
            shell.appendChild(pre);
            fireEvent.touchStart(pre, { touches: [{ clientX: 10, clientY: 180 }] });
            fireEvent.touchEnd(pre, { changedTouches: [{ clientX: 120, clientY: 182 }] });
            expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
            pre.remove();
        } finally {
            client.disconnect();
        }
    });

    it("renders pending UserQuestionRecord with options + free-text input and dispatches question.answer", async () => {
        const { client, socket } = createWave7AppHarness();
        try {
            client.selectThread(AGY_THREAD.id);
            render(<App client={client} />);

            const question: UserQuestionRecord = {
                id: "q-web-1",
                threadId: AGY_THREAD.id,
                turnId: "turn-1",
                source: "driver",
                header: "Deployment Target",
                prompt: "Where should we deploy this build?",
                options: [
                    { id: "staging", label: "Staging", description: "Pre-production cluster" },
                    { id: "prod", label: "Production", description: "Live traffic" },
                ],
                allowFreeText: true,
                status: "pending",
                createdAt: NOW,
            };

            act(() => {
                socket.emitMessage({
                    type: "event_delta",
                    events: [
                        {
                            seq: 2,
                            eventLogId: "log-w7",
                            timestamp: NOW,
                            threadId: AGY_THREAD.id,
                            event: {
                                type: "question.requested",
                                question,
                            },
                        },
                    ],
                });
            });

            // QuestionBanner appears above composer with header, prompt, options, and free-text input
            const banner = await screen.findByTestId("question-banner");
            expect(within(banner).getByText("Deployment Target")).toBeInTheDocument();
            expect(
                within(banner).getByText("Where should we deploy this build?"),
            ).toBeInTheDocument();
            expect(within(banner).getByRole("button", { name: /^Staging/i })).toBeInTheDocument();
            expect(
                within(banner).getByRole("button", { name: /^Production/i }),
            ).toBeInTheDocument();
            expect(within(banner).getByLabelText("Reply to agent question")).toBeInTheDocument();

            // Inbox badge includes the pending question
            const inboxTrigger = screen.getByTestId("inbox-popover-trigger");
            expect(inboxTrigger).toHaveAttribute(
                "aria-label",
                expect.stringContaining("1 pending"),
            );

            // Clicking an option pill dispatches question.answer with selectedOptionIds
            fireEvent.click(within(banner).getByRole("button", { name: /^Staging/i }));

            const optionCmd = socket.sent.find(
                (msg): msg is Extract<WsClientMessage, { type: "command" }> =>
                    msg.type === "command" && msg.command.type === "question.answer",
            );
            expect(optionCmd).toBeDefined();
            expect(optionCmd?.command).toEqual({
                type: "question.answer",
                questionId: "q-web-1",
                selectedOptionIds: ["staging"],
            });

            act(() => {
                socket.emitMessage({
                    type: "command_ack",
                    requestId: optionCmd!.requestId,
                    result: { ok: true },
                });
            });

            // Free-text submit on a second question dispatches question.answer with answer
            const freeTextQuestion: UserQuestionRecord = {
                id: "q-web-2",
                threadId: AGY_THREAD.id,
                turnId: "turn-2",
                source: "driver",
                prompt: "Enter custom release tag",
                allowFreeText: true,
                status: "pending",
                createdAt: NOW,
            };

            act(() => {
                socket.emitMessage({
                    type: "event_delta",
                    events: [
                        {
                            seq: 3,
                            eventLogId: "log-w7",
                            timestamp: NOW,
                            threadId: AGY_THREAD.id,
                            event: {
                                type: "question.resolved",
                                question: { ...question, status: "answered" },
                            },
                        },
                        {
                            seq: 4,
                            eventLogId: "log-w7",
                            timestamp: NOW,
                            threadId: AGY_THREAD.id,
                            event: {
                                type: "question.requested",
                                question: freeTextQuestion,
                            },
                        },
                    ],
                });
            });

            const banner2 = await screen.findByTestId("question-banner");
            const replyInput = within(banner2).getByLabelText("Reply to agent question");
            fireEvent.change(replyInput, { target: { value: "v2.4.0-rc1" } });
            fireEvent.click(within(banner2).getByRole("button", { name: /Submit/i }));

            const textCmd = [...socket.sent]
                .reverse()
                .find(
                    (msg): msg is Extract<WsClientMessage, { type: "command" }> =>
                        msg.type === "command" &&
                        msg.command.type === "question.answer" &&
                        msg.command.questionId === "q-web-2",
                );
            expect(textCmd?.command).toEqual({
                type: "question.answer",
                questionId: "q-web-2",
                answer: "v2.4.0-rc1",
            });
            act(() => {
                socket.emitMessage({
                    type: "command_ack",
                    requestId: textCmd!.requestId,
                    result: { ok: true },
                });
            });
        } finally {
            client.disconnect();
        }
    });
});
