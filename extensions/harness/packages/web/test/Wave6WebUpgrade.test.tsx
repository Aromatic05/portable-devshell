import type {
    BotAdapterDescriptor,
    BotStatusEntry,
    ProjectRecord,
} from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BotsView } from "../src/components/bots/BotsView.js";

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

        fireEvent.click(screen.getByRole("button", { name: /Add Bot/i }));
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
        fireEvent.click(within(editor).getByRole("button", { name: /Create Bot/i }));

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
