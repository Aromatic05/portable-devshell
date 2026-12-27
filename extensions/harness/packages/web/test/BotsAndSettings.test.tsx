import { render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BotsView } from "../src/components/bots/BotsView.js";
import * as T from "./WebTestSupport.js";

const BOT_THREAD = T.makeThread({
    id: "t-bot-1",
    sid: "s2",
    path: "/s2/bot",
    origin: "bot",
    isBot: true,
    title: "Release Guard",
    botPersona: {
        name: "Release Guard",
        description: "Monitors CI pipelines",
        systemPrompt: "Report failed CI builds concisely.",
        enabled: true,
    },
});
const USER_THREAD = T.makeThread({
    id: "t-user-1",
    sid: "s1",
    path: "/s1/main",
    title: "Feature Work",
    approvalProfile: "workspace-auto",
});

describe("Bots & Channels Hub, Triggers & ThreadDetailsCard Automation", () => {
    it("navigates to standalone Bots Hub from Sidebar, runs bot.test, and jumps to bot thread", async () => {
        const alertThread = T.makeThread({
            id: "t-bot-alert",
            sid: "s2",
            path: "/s2/bot",
            origin: "bot",
            runState: "completed",
            title: "Deploy Bot Alert",
        });
        const { client, socket } = T.renderHarnessApp({
            threads: [USER_THREAD, alertThread],
            pendingApprovals: [],
            bots: [T.makeBot()],
            botAdapters: T.SAMPLE_ADAPTERS,
            onCommandResult: (c) =>
                c.type === "bot.test" ? { ok: true, message: "HTTP 200 OK" } : { ok: true },
        });
        const botsBtn = T.byId("sidebar-bots-btn");
        expect(botsBtn).toHaveTextContent(/Bots.*1/);
        T.click(botsBtn);
        const view = await screen.findByTestId("bots-view");
        T.hasTexts(view, "1 running", "Deploy Bot Alert");
        T.clickId("bots-tab-channels", view);
        T.hasTexts(view, "CI Alerts");
        T.clickBtn(/^Test$/i, view);
        await socket.wait({ type: "bot.test", botId: "bot-1" });
        T.hasTexts(view, "HTTP 200 OK");
        T.clickId("bots-tab-sessions", view);
        T.clickId("open-bot-chat-t-bot-alert", view);
        T.noId("bots-view");
        expect(client.getSnapshot().activeThreadId).toBe("t-bot-alert");
    });

    it("supports Channels CRUD (toggle, deduplicated webhook form, delete confirm) and Configure Channels CTA", async () => {
        const onUpsertBot = vi.fn(async () => undefined);
        const onDeleteBot = vi.fn(async () => undefined);
        const onSetBotEnabled = vi.fn(async () => undefined);
        const { unmount } = render(
            <BotsView
                {...T.makeBotsViewProps({
                    bots: [T.makeBot()],
                    onUpsertBot,
                    onDeleteBot,
                    onSetBotEnabled,
                })}
            />,
        );
        T.clickId("bots-tab-channels");
        T.click(screen.getByRole("switch"));
        await waitFor(() => expect(onSetBotEnabled).toHaveBeenCalledWith("bot-1", false));
        T.clickBtn(/Add Channel/i);
        const ed = T.byId("bots-editor-panel");
        for (const label of [/Outbound.*URL/i, /Secret/i, /Allowed Chat IDs/i])
            expect(within(ed).getAllByLabelText(label)).toHaveLength(1);
        expect(within(ed).queryByText("Webhook Settings")).not.toBeInTheDocument();
        const prev = T.byId("webhook-endpoint-preview", ed);
        expect(T.byId("webhook-inbound-url", prev)).toHaveTextContent("/api/webhooks/<bot-id>");
        expect(within(prev).getByRole("button", { name: /Copy URL/i })).toBeInTheDocument();
        expect(within(prev).getByRole("button", { name: /Copy curl/i })).toBeInTheDocument();
        T.fillPh(/Deploy Notifications Webhook/i, "Release Hook", ed);
        T.fillPh(/hooks\.example\.com/i, "https://hooks.example.com/release", ed);
        T.clickBtn(/Create Channel|Create Bot|Save/i, ed);
        await waitFor(() =>
            expect(onUpsertBot).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: "Release Hook",
                    kind: "webhook",
                    outboundUrl: "https://hooks.example.com/release",
                }),
            ),
        );
        T.clickBtn(/^Delete$/i);
        T.clickBtn(/Confirm Delete/i);
        await waitFor(() => expect(onDeleteBot).toHaveBeenCalledWith("bot-1"));
        unmount();

        render(
            <BotsView
                {...T.makeBotsViewProps({ botThreads: [BOT_THREAD], allThreads: [BOT_THREAD] })}
            />,
        );
        T.clickBtn("Configure Channels", T.byId("bots-no-channels-cta"));
        expect(T.byId("bots-tab-channels")).toHaveAttribute("aria-selected", "true");
    });

    it("renders webhook inbound URL/curl copy + Recent Deliveries (3->4 expand) and clean Telegram Ready form", async () => {
        const writeText = T.mockClipboard();
        const onUpsertBot = vi.fn(async () => undefined);
        const webhookBot = T.makeBot({
            config: {
                id: "bot-hook-1",
                name: "Ops Webhook",
                outboundUrl: "https://hooks.example.com/ops",
                secretRef: "HARNESS_WEBHOOK_SECRET",
            },
            lastActivityAt: T.NOW,
            recentDeliveries: [
                {
                    timestamp: T.NOW,
                    direction: "in",
                    ok: true,
                    statusCode: 200,
                    summary: "Inbound command from chat ops",
                },
                {
                    timestamp: T.NOW,
                    direction: "out",
                    ok: false,
                    statusCode: 502,
                    summary: "Outbound delivery failed: Bad Gateway",
                },
                {
                    timestamp: T.NOW,
                    direction: "out",
                    ok: true,
                    statusCode: 200,
                    summary: "Delivered turn.completed summary",
                },
                {
                    timestamp: T.NOW,
                    direction: "in",
                    ok: true,
                    statusCode: 202,
                    summary: "Queued follow-up message",
                },
            ],
        });
        render(<BotsView {...T.makeBotsViewProps({ bots: [webhookBot], onUpsertBot })} />);
        T.clickId("bots-tab-channels");
        const card = T.byId("bot-card-bot-hook-1");
        const ep = T.byId("webhook-endpoint-bot-hook-1", card);
        const urlEl = T.byId("webhook-inbound-url", ep);
        expect(urlEl.textContent).toContain("/api/webhooks/bot-hook-1");
        T.clickBtn(/Copy URL/i, ep);
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(urlEl.textContent);
            expect(within(ep).getByRole("button", { name: /Copied!/i })).toBeInTheDocument();
        });
        T.clickBtn(/Copy curl/i, ep);
        await waitFor(() => {
            expect(writeText).toHaveBeenLastCalledWith(
                expect.stringContaining(`curl -X POST "${urlEl.textContent}"`),
            );
            expect(writeText).toHaveBeenLastCalledWith(
                expect.stringContaining('-H "X-Harness-Secret: <secret>"'),
            );
        });

        const deliv = T.byId("bot-deliveries-bot-hook-1", card);
        expect(deliv).toHaveTextContent("Recent Deliveries (4)");
        expect(within(deliv).getAllByTestId("bot-delivery-row")).toHaveLength(3);
        for (const t of ["IN", "OUT", "502", "Inbound command from chat ops", "Bad Gateway"])
            expect(deliv).toHaveTextContent(t);
        T.clickBtn(/Show all 4/i, deliv);
        expect(within(deliv).getAllByTestId("bot-delivery-row")).toHaveLength(4);
        expect(deliv).toHaveTextContent("Queued follow-up message");

        const tg = T.byId("bot-adapter-telegram");
        T.hasTexts(tg, "Ready", "Inbound", "Outbound", "Approvals");
        T.clickBtn(/Configure/i, tg);
        const ed = T.byId("bots-editor-panel");
        expect(T.byId("telegram-settings-section", ed)).toBeInTheDocument();
        T.hasTexts(ed, /@userinfobot/i);
        expect(within(ed).getAllByLabelText(/Allowed Chat IDs/i)).toHaveLength(1);
        expect(within(ed).queryByLabelText(/Outbound Webhook URL/i)).not.toBeInTheDocument();
        expect(within(ed).queryByLabelText(/Shared Secret/i)).not.toBeInTheDocument();
        T.noId("webhook-endpoint-preview", ed);
        T.fillLabel(/^Name$/i, "Ops Telegram", ed);
        T.fillLabel(/Bot Token/i, "TELEGRAM_BOT_TOKEN", ed);
        T.fillLabel(/API Base URL/i, "https://tg-proxy.example.com", ed);
        T.fillLabel(/Allowed Chat IDs/i, "123456789, -100999", ed);
        T.clickBtn(/Create Channel|Create Bot/i, ed);
        await waitFor(() =>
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
            ),
        );
    });

    it("manages bot sessions, persona, channel bindings, triggers, and ThreadDetailsCard automation end-to-end", async () => {
        const writeText = T.mockClipboard();
        const cbTrig = T.makeTrigger({ id: "trig-cb-1", threadId: "t-bot-1" });
        const cronTrig = T.makeTrigger({
            id: "trig-user-1",
            threadId: "t-user-1",
            label: "Nightly Lint Check",
            matchers: [{ kind: "timer", cron: "0 2 * * *" }],
            callbackId: undefined,
            callbackSecret: undefined,
            triggerCount: 0,
            nextFireAt: "2026-12-27T02:00:00.000Z",
        });
        const botBind = T.makeBinding({ id: "bind-1", threadId: "t-bot-1", channelId: "ch-tg-1" });
        const userBind = T.makeBinding({
            id: "bind-2",
            threadId: "t-user-1",
            channelId: "ch-hook-1",
            label: "CI Hook",
            targetChatId: undefined,
            inboundEnabled: false,
            replyMode: "explicit_only",
        });

        const { socket } = T.renderHarnessApp({
            threads: [USER_THREAD, BOT_THREAD],
            activeThreadId: "t-user-1",
            pendingApprovals: [],
            bots: [
                T.makeBot({ config: { id: "ch-tg-1", name: "Ops Telegram", kind: "telegram" } }),
                T.makeBot({ config: { id: "ch-hook-1", name: "Deploy Webhook", kind: "webhook" } }),
            ],
            botAdapters: T.SAMPLE_ADAPTERS,
            triggers: [cbTrig, cronTrig],
            channelBindings: [botBind, userBind],
            detailTriggers: [cronTrig],
            detailBindings: [userBind],
            onCommandResult: (c) =>
                c.type === "thread.create" ? { threadId: "t-bot-new" } : { ok: true },
        });

        const autoSec = T.byId(
            "details-automation-section",
            await screen.findByTestId("thread-details-card"),
        );
        expect(T.byId("details-bound-channels", autoSec)).toHaveTextContent("CI Hook");
        const uRow = T.byId("details-trigger-trig-user-1", autoSec);
        expect(uRow).toHaveTextContent(/Nightly Lint Check.*Cron/);
        T.clickRole("switch", "Toggle trigger Nightly Lint Check", uRow);
        T.clickBtn("Fire trigger Nightly Lint Check", uRow);
        T.clickBtn("Delete trigger Nightly Lint Check", uRow);
        T.clickBtn("Confirm delete trigger Nightly Lint Check", uRow);
        T.clickId("details-promote-bot-btn", autoSec);
        await socket.wait({
            type: "trigger.set_enabled",
            triggerId: "trig-user-1",
            enabled: false,
        });
        socket.has({ type: "trigger.fire", triggerId: "trig-user-1" });
        socket.has({ type: "trigger.delete", triggerId: "trig-user-1" });
        await socket.waitMatch({
            type: "thread.update",
            threadId: "t-user-1",
            isBot: true,
            botPersona: expect.objectContaining({ name: "Feature Work", enabled: true }),
        });

        T.clickId("details-manage-bots-btn", autoSec);
        const view = await screen.findByTestId("bots-view");
        expect(T.byId("bots-tab-sessions", view)).toHaveAttribute("aria-selected", "true");
        expect(T.byId("bot-session-detail-t-user-1", view)).toBeInTheDocument();

        T.clickId("new-bot-session-btn", view);
        const cr = T.byId("bot-session-creator", view);
        T.fillPh(/Release Monitor Bot/i, "Pager Bot", cr);
        T.fillPh(/Watches CI runs/i, "On-call triage assistant", cr);
        T.fillPh(/autonomous assistant/i, "Always summarize root cause first.", cr);
        T.clickBtn("Create Bot Session", cr);
        await socket.waitMatch({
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
        });

        const botCard = T.byId("bot-session-card-t-bot-1", view);
        T.hasTexts(botCard, "Telegram Bot", "1 trigger");
        T.clickId("bot-session-toggle-t-bot-1", botCard);
        const detail = T.byId("bot-session-detail-t-bot-1", botCard);
        T.typeIn(
            within(detail).getByDisplayValue("Report failed CI builds concisely."),
            "Report failed CI builds with commit hash.",
        );
        T.clickBtn("Save Persona", detail);
        await socket.waitMatch({
            type: "thread.update",
            threadId: "t-bot-1",
            isBot: true,
            botPersona: expect.objectContaining({
                name: "Release Guard",
                systemPrompt: "Report failed CI builds with commit hash.",
            }),
        });

        T.clickId("mount-channel-btn-t-bot-1", detail);
        const mf = T.byId("mount-channel-form-t-bot-1", detail);
        T.fillPh("e.g. Ops Group", "Release Room", mf);
        T.fillPh("-100123456 or ops", "-100777", mf);
        T.clickBtn("Save Binding", mf);
        T.clickBtn("Remove binding Ops Group", detail);
        expect(
            socket.commands.some(
                (c) => c.type === "channel_binding.delete" && c.bindingId === "bind-1",
            ),
        ).toBe(false);
        T.clickBtn("Confirm Remove", detail);
        await socket.waitMatch({
            type: "channel_binding.upsert",
            threadId: "t-bot-1",
            channelId: "ch-tg-1",
            label: "Release Room",
            targetChatId: "-100777",
            replyMode: "fallback",
        });
        await socket.wait({ type: "channel_binding.delete", bindingId: "bind-1" });

        const cbRow = T.byId("trigger-row-trig-cb-1", detail);
        T.idHas("trigger-callback-url-trig-cb-1", "/api/callbacks/gh-release", cbRow);
        T.clickId("copy-callback-url-trig-cb-1", cbRow);
        await waitFor(() =>
            expect(writeText).toHaveBeenCalledWith(
                expect.stringContaining("/api/callbacks/gh-release"),
            ),
        );
        T.clickId("copy-callback-curl-trig-cb-1", cbRow);
        await waitFor(() =>
            expect(writeText).toHaveBeenLastCalledWith(
                expect.stringContaining('-H "X-Harness-Secret: <secret>"'),
            ),
        );
        T.clickId("fire-trigger-trig-cb-1", cbRow);
        T.clickRole("switch", "Toggle trigger GitHub Release Callback", cbRow);
        T.clickBtn("Delete trigger GitHub Release Callback", cbRow);
        expect(
            socket.commands.some((c) => c.type === "trigger.delete" && c.triggerId === "trig-cb-1"),
        ).toBe(false);
        T.clickBtn("Confirm Delete", cbRow);
        await socket.wait({ type: "trigger.fire", triggerId: "trig-cb-1" });
        await socket.wait({ type: "trigger.set_enabled", triggerId: "trig-cb-1", enabled: false });
        await socket.wait({ type: "trigger.delete", triggerId: "trig-cb-1" });

        T.clickId("add-trigger-btn-t-bot-1", detail);
        const tf = T.byId("add-trigger-form-t-bot-1", detail);
        T.clickBtn("One-shot Timer", tf);
        T.fillLabel(/Label/i, "Followup in 10m", tf);
        T.fillLabel("Timer delay amount", "10", tf);
        T.clickBtn("Create Trigger", tf);
        await socket.waitMatch({
            type: "trigger.upsert",
            threadId: "t-bot-1",
            label: "Followup in 10m",
            once: true,
            matchers: [{ kind: "timer", afterMs: 600_000 }],
        });
    });
});

describe("ProjectSettingsModal & Global SettingsModal", () => {
    it("edits project defaults, instructions, memory, scripts, approvalRules, and enforces Ctrl+, mutual exclusion", async () => {
        const { socket } = T.renderHarnessApp();
        T.clickBtn("Project settings for portable-devshell");
        const ed = await screen.findByTestId("project-settings-editor");
        T.fillLabel("Default Model", "gpt-5.4-mini", ed);
        T.clickBtn("Save Project Settings", ed);
        await socket.waitMatch({
            type: "project.update",
            projectId: "proj-1",
            defaultModel: "gpt-5.4-mini",
        });

        T.clickRole("tab", "Instructions", ed);
        T.clickBtn("Strict TypeScript", ed);
        T.clickBtn("Save Instructions", ed);
        await socket.waitMatch({
            type: "project.update",
            projectId: "proj-1",
            instructions: expect.stringContaining("Enforce strict TypeScript"),
        });

        T.clickRole("tab", /Project Memory/i, ed);
        await waitFor(() => T.hasTexts(ed, "Strict Prettier Style"));
        T.clickRole("tab", /Scripts/i, ed);
        T.hasTexts(ed, "Project Scripts");

        T.clickRole("tab", /Permissions & ACL/i, ed);
        const perms = T.byId("project-permissions-panel", ed);
        T.fillLabel("Tool Name", "ds_bash_run", perms);
        T.fillLabel("Pattern (optional)", "pnpm test*", perms);
        T.fillLabel("Description / Label (optional)", "Allow test runner", perms);
        T.clickBtn("Add Rule", perms);
        await socket.waitMatch({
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
        });
        T.keyDown(window, ",", { ctrlKey: true });
        expect(await screen.findByTestId("settings-modal")).toBeInTheDocument();
        T.noId("project-settings-editor");
    });

    it("operates SettingsModal Agent Providers Master-Detail, Refresh Probe, and Memory Panel with event_delta deletion", async () => {
        const { socket } = T.renderHarnessApp();
        T.clickBtn("Providers & Environments");
        const modal = await screen.findByTestId("settings-modal");
        expect(within(modal).getAllByText("Native Primary").length).toBeGreaterThanOrEqual(1);
        T.hasTexts(modal, "Codex CLI");
        T.clickBtn("Refresh Probe", modal);
        socket.has({ type: "driver.probe", driverInstanceId: "drv-native" });
        T.clickBtn(/Codex CLI/i, modal);
        expect(within(modal).getByDisplayValue("o4-mini")).toBeInTheDocument();
        T.hasTexts(modal, "MCP Injection");
        T.clickRole("tab", "Memory", modal);
        await waitFor(() => T.hasTexts(modal, "Strict Prettier Style"));
        T.clickBtn("Delete memory repo.formatting", modal);
        socket.has({ type: "memory.delete", memoryId: "mem-1" });
        socket.emitEventDelta([{ event: { type: "memory.deleted", memoryId: "mem-1" } }]);
        expect(within(modal).queryByText("Strict Prettier Style")).not.toBeInTheDocument();
    });

    it("manages layered prompts (global prompt, per-agent toggles/appendix, composed preview) and project workspace file banner", async () => {
        const { client, socket } = T.renderHarnessApp();
        const previewSpy = vi
            .spyOn(client, "getPromptPreview")
            .mockImplementation(async (driverId) => ({
                driverId,
                driverKind: driverId === "drv-codex" ? "codex" : "native",
                mode: driverId === "drv-codex" ? "append" : "full",
                parts: [
                    ...(driverId === "drv-codex"
                        ? []
                        : [
                              {
                                  id: "base",
                                  source: "base" as const,
                                  label: "Base System Prompt (Built-in)",
                                  content: "Core working guidelines.",
                                  enabled: true,
                                  chars: 24,
                                  estimatedTokens: 6,
                              },
                          ]),
                    {
                        id: "global",
                        source: "global" as const,
                        label: "Global Instructions",
                        content: "## Global Instructions\nBe concise.",
                        enabled: true,
                        chars: 34,
                        estimatedTokens: 9,
                    },
                    {
                        id: "memory",
                        source: "memory" as const,
                        label: "Relevant Memory",
                        content: "## Relevant Memory\n- Use 4 spaces.",
                        enabled: false,
                        chars: 34,
                        estimatedTokens: 9,
                    },
                ],
                combined: "## Global Instructions\nBe concise.",
                totalChars: 34,
                totalEstimatedTokens: 9,
                workspaceFiles: [
                    {
                        filename: "AGENTS.md",
                        chars: 1200,
                        preview: "# Repo Guidelines",
                    },
                ],
            }));

        T.clickBtn("Providers & Environments");
        const modal = await screen.findByTestId("settings-modal");
        T.clickRole("tab", "Prompts", modal);
        const panel = await within(modal).findByTestId("prompts-panel");

        // 1) Global prompt save
        T.fillLabel("Global Base Prompt", "Always verify with unit tests.", panel);
        T.clickBtn("Save Global Instructions", panel);
        await socket.waitMatch({
            type: "settings.update",
            patch: { globalPrompt: "Always verify with unit tests." },
        });

        // 2) Per-agent prompt parts: native full mode + appendix + toggle
        T.hasTexts(panel, "Full system prompt");
        T.fillLabel("Agent Appendix", "Batch read-only calls.", panel);
        T.clickRole("switch", "Relevant Memory", panel);
        T.clickBtn("Save Agent Prompt", panel);
        await socket.waitMatch({
            type: "driver.upsert",
            config: expect.objectContaining({
                id: "drv-native",
                promptConfig: {
                    appendix: "Batch read-only calls.",
                    sections: { memory: false },
                },
            }),
        });

        // Switch to Codex driver pill -> appended mode badge
        T.clickRole("tab", /Codex CLI/i, panel);
        T.hasTexts(panel, "Appended to host prompt");

        // 3) Composed preview renders parts, token count, and raw combined toggle
        const previewCard = T.byId("prompt-preview-card", panel);
        await waitFor(() =>
            expect(T.byId("prompt-preview-totals", previewCard)).toHaveTextContent(/~9 tokens/),
        );
        expect(T.byId("prompt-preview-part-global", previewCard)).toHaveTextContent("[Global]");
        expect(T.byId("prompt-preview-part-memory", previewCard)).toHaveTextContent("Disabled");
        T.clickBtn("Raw Combined", previewCard);
        expect(T.byId("prompt-preview-raw", previewCard)).toHaveTextContent("Be concise.");
        expect(previewSpy).toHaveBeenCalled();

        // 4) Project Instructions workspace file discovery banner
        T.clickBtn("Close settings");
        T.clickBtn("Project settings for portable-devshell");
        const ed = await screen.findByTestId("project-settings-editor");
        T.clickRole("tab", "Instructions", ed);
        const banner = await within(ed).findByTestId("project-workspace-files-banner");
        T.hasTexts(banner, /Auto-discovered from repo/i, /AGENTS\.md/);
    });
});
