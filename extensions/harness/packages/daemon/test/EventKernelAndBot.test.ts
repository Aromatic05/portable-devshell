import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
    DriverCapabilities,
    DriverInstanceConfig,
    EventWaitResult,
    HarnessEvent,
    JsonValue,
    StoredEventEnvelope,
    ThreadPlanStep,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import {
    EventStore,
    HarnessDaemonServer,
    HarnessOrchestrator,
    MAX_TOOL_CALL_OUTPUT_BYTES,
    TelegramChannelAdapter,
    WebhookChannelAdapter,
    computeNextCronFireAt,
    type TaskInspectObservation,
    type TelegramUpdate,
} from "../src/index.js";

class ScriptedDriver implements EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: DriverCapabilities = {
        streaming: true,
        thinking: false,
        resume: true,
        steer: false,
        followUp: true,
        fork: true,
        rollbackConversation: false,
        approvalInterception: true,
        mcpInjection: true,
        disableBuiltinTools: true,
        modelSelection: true,
    };

    onRunTurn?: (
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ) => Promise<DriverTurnResult>;

    async probe() {
        return { available: true, installed: true, status: "ready" as const };
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (this.onRunTurn) {
            return await this.onRunTurn(instance, context);
        }
        const text = `echo:${context.inputText}`;
        context.emit({
            type: "assistant_delta",
            itemId: `asst:${context.turnId}`,
            delta: text,
        });
        return { status: "completed", assistantText: text };
    }
}

async function waitForCondition(
    predicate: () => boolean,
    timeoutMs = 5_000,
    intervalMs = 15,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function createTestHarness(options?: {
    taskInspector?: (params: {
        threadId: string;
        taskId: string;
        instance?: string;
        signal: AbortSignal;
    }) => Promise<TaskInspectObservation | undefined>;
    heartbeatMs?: number;
    taskPollInitialMs?: number;
    taskPollMaxMs?: number;
    channelFetch?: typeof fetch;
    dbPath?: string;
    dataDir?: string;
}) {
    const tempDir = options?.dataDir ?? (await mkdtemp(join(tmpdir(), "harness-ek-bot-")));
    const dbPath = options?.dbPath ?? join(tempDir, "harness.sqlite");
    const store = new EventStore({ dbPath });
    const driver = new ScriptedDriver();
    const registry = new DriverRegistry();
    registry.register(driver);

    const orchestrator = new HarnessOrchestrator({
        store,
        registry,
        dataDir: tempDir,
        autoBackgroundRefresh: false,
        autoStartSchedules: false,
        disableTelegramPolling: true,
        ...(options?.taskInspector ? { taskInspector: options.taskInspector } : {}),
        ...(options?.heartbeatMs !== undefined
            ? { eventWaitHeartbeatMs: options.heartbeatMs }
            : {}),
        ...(options?.taskPollInitialMs !== undefined
            ? { taskPollInitialMs: options.taskPollInitialMs }
            : {}),
        ...(options?.taskPollMaxMs !== undefined ? { taskPollMaxMs: options.taskPollMaxMs } : {}),
        ...(options?.channelFetch ? { channelFetch: options.channelFetch } : {}),
    });

    await orchestrator.start();

    const server = new HarnessDaemonServer({
        orchestrator,
        host: "127.0.0.1",
        port: 0,
        dataDir: tempDir,
    });
    const started = await server.start();

    const cleanup = async () => {
        await started.close();
        await orchestrator.close();
        store.close();
        if (!options?.dataDir) {
            await rm(tempDir, { recursive: true, force: true });
        }
    };

    return { tempDir, dbPath, store, driver, orchestrator, server, started, cleanup };
}

describe("EventKernel, Persistent Triggers, Session-first Bot & Streaming Progress", () => {
    it("1. event_wait sync blocks on timer, callback, agent, task (pattern + exit via mocked task_inspect), match='all', abort cancellation, and onProgress heartbeat", async () => {
        let taskPollCount = 0;
        const harness = await createTestHarness({
            heartbeatMs: 35,
            taskPollInitialMs: 20,
            taskPollMaxMs: 60,
            taskInspector: async ({ taskId }) => {
                taskPollCount += 1;
                if (taskId === "task-pattern") {
                    if (taskPollCount === 1) {
                        return { status: "running", output: "booting server...\n" };
                    }
                    return {
                        status: "running",
                        output: "booting server...\nREADY on http://127.0.0.1:3000\n",
                    };
                }
                if (taskId === "task-exit") {
                    if (taskPollCount < 2) {
                        return { status: "running", output: "compiling..." };
                    }
                    return {
                        status: "exited",
                        exitCode: 0,
                        output: "compiling...\nbuild succeeded",
                    };
                }
                return { status: "running", output: "" };
            },
        });

        try {
            const { orchestrator, store, driver, started } = harness;
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "EventKernelProj",
                target: { instance: "local", path: harness.tempDir },
            })) as { projectId: string };

            const mainThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "Main Session",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const workerThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                parentThreadId: mainThread.threadId,
                name: "worker",
                title: "Worker Agent",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const issued = orchestrator.bridge.issueScope({
                threadId: mainThread.threadId,
                sid: mainThread.sid,
                selfPath: mainThread.path,
                projectId: proj.projectId,
                driverKind: "native",
                executionMode: "local-hybrid",
                exposureMode: "eager",
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
            });
            const executor = orchestrator.bridge.createDirectToolExecutor(issued.scope);

            // Verify progressive discovery & eager exposure include event_wait, trigger_*, channel_*
            const eagerTools = (await executor.listTools()).map((t) => t.name);
            for (const expectedTool of [
                "event_wait",
                "trigger_upsert",
                "trigger_list",
                "trigger_delete",
                "channel_list",
                "channel_reply",
                "channel_send",
            ]) {
                assert.ok(eagerTools.includes(expectedTool), `Expected tool ${expectedTool}`);
            }

            // A. Timer + onProgress heartbeat
            const heartbeats: string[] = [];
            const timerRes = await executor.callTool(
                "event_wait",
                {
                    events: [{ kind: "timer", afterMs: 110 }],
                    match: "any",
                },
                new AbortController().signal,
                (chunk) => heartbeats.push(chunk),
            );
            assert.equal(timerRes.isError, undefined);
            const timerData = timerRes.raw as unknown as EventWaitResult;
            assert.equal(timerData.matched, true);
            assert.equal(timerData.timedOut, false);
            assert.equal(timerData.aborted, false);
            assert.equal(timerData.events.length, 1);
            assert.equal(timerData.events[0]!.kind, "timer");
            assert.ok(
                heartbeats.length >= 2,
                `Expected >=2 progress heartbeats during 110ms wait (got ${heartbeats.length})`,
            );

            // B. TaskWatcher regex pattern match via mocked task_inspect
            taskPollCount = 0;
            const patternRes = await executor.callTool(
                "event_wait",
                {
                    events: [
                        {
                            kind: "task",
                            taskId: "task-pattern",
                            on: "pattern",
                            pattern: "READY on http://127\\.0\\.0\\.1:\\d+",
                        },
                    ],
                    timeoutMs: 2_000,
                },
                new AbortController().signal,
            );
            const patternData = patternRes.raw as unknown as EventWaitResult;
            assert.equal(patternData.matched, true);
            assert.equal(patternData.events[0]!.kind, "task");
            assert.equal(patternData.events[0]!.sourceId, "task-pattern");

            // C. TaskWatcher exit match via mocked task_inspect
            taskPollCount = 0;
            const exitRes = await executor.callTool(
                "event_wait",
                {
                    events: [{ kind: "task", taskId: "task-exit", on: "exit" }],
                    timeoutMs: 2_000,
                },
                new AbortController().signal,
            );
            const exitData = exitRes.raw as unknown as EventWaitResult;
            assert.equal(exitData.matched, true);
            assert.equal(exitData.events[0]!.kind, "task");
            assert.ok(exitData.events[0]!.summary.includes("exitCode=0"));

            // D. match: "all" combining callback (via HTTP POST /api/callbacks/:id) AND agent completion
            driver.onRunTurn = async (_inst, ctx) => {
                await new Promise((r) => setTimeout(r, 40));
                return { status: "completed", assistantText: `done:${ctx.inputText}` };
            };

            const allPromise = executor.callTool(
                "event_wait",
                {
                    events: [
                        { kind: "callback", callbackId: "ci-build-42" },
                        { kind: "agent", agent: "worker", on: "completed" },
                    ],
                    match: "all",
                    timeoutMs: 3_000,
                },
                new AbortController().signal,
            );

            // Trigger agent turn first
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: workerThread.threadId,
                message: "run tests",
            });
            await waitForCondition(
                () => store.getThread(workerThread.threadId)?.runState === "completed",
            );

            // Still waiting because callback has not arrived yet; now fire HTTP callback
            const cbResp = await fetch(`${started.url}/api/callbacks/ci-build-42`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "green", buildId: 42 }),
            });
            assert.equal(cbResp.status, 200);
            const cbBody = (await cbResp.json()) as {
                ok: boolean;
                callbackId: string;
                matchedWaiters: number;
                matchedTriggers: number;
            };
            assert.equal(cbBody.ok, true);
            assert.equal(cbBody.callbackId, "ci-build-42");
            assert.equal(cbBody.matchedWaiters, 1);

            const allRes = await allPromise;
            const allData = allRes.raw as unknown as EventWaitResult;
            assert.equal(allData.matched, true);
            assert.equal(allData.pendingCount, 0);
            assert.equal(allData.events.length, 2);
            const kinds = new Set(allData.events.map((e) => e.kind));
            assert.ok(kinds.has("agent"));
            assert.ok(kinds.has("callback"));

            // E. Abort cancellation
            const abortCtrl = new AbortController();
            const abortPromise = executor.callTool(
                "event_wait",
                {
                    events: [{ kind: "callback", callbackId: "never-fires" }],
                    timeoutMs: 10_000,
                },
                abortCtrl.signal,
            );
            setTimeout(() => abortCtrl.abort(), 40);
            const abortRes = await abortPromise;
            const abortData = abortRes.raw as unknown as EventWaitResult;
            assert.equal(abortData.matched, false);
            assert.equal(abortData.aborted, true);
            assert.equal(abortData.timedOut, false);
            assert.equal(abortData.pendingCount, 1);

            // F. Cron nextFireAt calculation sanity check
            const baseDate = new Date("2026-06-15T10:07:30.000Z").getTime();
            const nextCron = computeNextCronFireAt("*/15 * * * *", baseDate);
            assert.ok(nextCron !== undefined);
            assert.equal(new Date(nextCron).toISOString(), "2026-06-15T10:15:00.000Z");
        } finally {
            await harness.cleanup();
        }
    });

    it("2. trigger_upsert delivers async mailbox wakeups (idle wakeup, busy followUp queueing, once:true atomic auto-disable, HTTP callback secret auth, and isolated context)", async () => {
        const harness = await createTestHarness();
        try {
            const { orchestrator, store, driver, started } = harness;
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "TriggerProj",
                target: { instance: "local", path: harness.tempDir },
            })) as { projectId: string };

            const thread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "Ops Session",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const issued = orchestrator.bridge.issueScope({
                threadId: thread.threadId,
                sid: thread.sid,
                selfPath: thread.path,
                projectId: proj.projectId,
                driverKind: "native",
                executionMode: "local-hybrid",
                exposureMode: "eager",
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
            });
            const executor = orchestrator.bridge.createDirectToolExecutor(issued.scope);

            const receivedInputs: string[] = [];
            let holdFirstTurn: (() => void) | undefined;

            driver.onRunTurn = async (_inst, ctx) => {
                receivedInputs.push(ctx.inputText);
                if (ctx.inputText === "long-running-work") {
                    await new Promise<void>((resolveHold) => {
                        holdFirstTurn = resolveHold;
                    });
                }
                const reply = `handled:${ctx.inputText.slice(0, 40)}`;
                ctx.emit({
                    type: "assistant_delta",
                    itemId: `asst:${ctx.turnId}`,
                    delta: reply,
                });
                return { status: "completed", assistantText: reply };
            };

            // A. Upsert a once=true callback trigger WITHOUT callbackId -> auto-generates callbackId, callbackSecret, callbackPath
            const upsertRes = await executor.callTool(
                "trigger_upsert",
                {
                    label: "Deploy Webhook",
                    once: true,
                    matchers: [{ kind: "callback", callbackId: "" }],
                    deliveryMode: "followUp",
                    prompt: "Inspect deployment result",
                },
                new AbortController().signal,
            );
            assert.equal(upsertRes.isError, undefined);
            const created = upsertRes.raw as {
                trigger: { id: string; enabled: boolean; once: boolean; triggerCount: number };
                callbackId: string;
                callbackSecret: string;
                callbackPath: string;
            };
            assert.ok(created.callbackId.startsWith("cb_"));
            assert.ok(created.callbackSecret.length >= 16);
            assert.equal(created.callbackPath, `/api/callbacks/${created.callbackId}`);

            // Secret rejection: missing secret -> 401
            const noSecResp = await fetch(`${started.url}${created.callbackPath}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ deploy: "v1" }),
            });
            assert.equal(noSecResp.status, 401);

            // Secret rejection: wrong secret -> 401
            const badSecResp = await fetch(`${started.url}${created.callbackPath}`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-harness-secret": "wrong-secret",
                },
                body: JSON.stringify({ deploy: "v1" }),
            });
            assert.equal(badSecResp.status, 401);

            // Valid secret via X-Harness-Secret -> fires & wakes idle session!
            const okResp = await fetch(`${started.url}${created.callbackPath}`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-harness-secret": created.callbackSecret,
                },
                body: JSON.stringify({ deploy: "v1", ok: true }),
            });
            assert.equal(okResp.status, 200);
            const okJson = (await okResp.json()) as {
                ok: boolean;
                matchedTriggers: number;
            };
            assert.equal(okJson.ok, true);
            assert.equal(okJson.matchedTriggers, 1);

            await waitForCondition(() => receivedInputs.length >= 1);
            assert.ok(receivedInputs[0]!.includes("Deploy Webhook"));
            assert.ok(receivedInputs[0]!.includes("Inspect deployment result"));

            // Verify once:true atomically disabled trigger and second callback does NOT fire
            const storedAfterOnce = store.getTrigger(created.trigger.id);
            assert.equal(storedAfterOnce?.enabled, false);
            assert.equal(storedAfterOnce?.triggerCount, 1);

            const secondResp = await fetch(
                `${started.url}${created.callbackPath}?secret=${encodeURIComponent(created.callbackSecret)}`,
                { method: "GET" },
            );
            assert.equal(secondResp.status, 200);
            const secondJson = (await secondResp.json()) as { matchedTriggers: number };
            assert.equal(secondJson.matchedTriggers, 0);

            // B. Busy session followUp queueing: create a recurring callback trigger, start a busy turn, fire callback
            const recurringRes = await executor.callTool(
                "trigger_upsert",
                {
                    label: "Alert Listener",
                    once: false,
                    matchers: [{ kind: "callback", callbackId: "alert-hook" }],
                    callbackId: "alert-hook",
                    callbackSecret: "alert-sec-999",
                    deliveryMode: "followUp",
                    prompt: "Triage alert",
                },
                new AbortController().signal,
            );
            assert.equal(recurringRes.isError, undefined);

            await waitForCondition(
                () => store.getThread(thread.threadId)?.runState === "completed",
            );
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: thread.threadId,
                message: "long-running-work",
            });
            await waitForCondition(() => holdFirstTurn !== undefined);

            // Fire callback while session is busy -> queued as followUp!
            const busyCbResp = await fetch(`${started.url}/api/callbacks/alert-hook`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer alert-sec-999",
                },
                body: JSON.stringify({ severity: "high" }),
            });
            assert.equal(busyCbResp.status, 200);
            await waitForCondition(() => store.listQueuedTurns(thread.threadId).length === 1);

            // Release active turn -> queued trigger turn drains automatically!
            holdFirstTurn!();
            await waitForCondition(
                () =>
                    receivedInputs.some((msg) => msg.includes("Alert Listener")) &&
                    store.getThread(thread.threadId)?.runState === "completed",
            );

            // C. Timer trigger fires automatically on due timer
            await orchestrator.handleCommand({
                type: "trigger.upsert",
                threadId: thread.threadId,
                label: "Quick Timer",
                once: true,
                matchers: [{ kind: "timer", afterMs: 60 }],
                prompt: "Run quick health check",
            });
            await waitForCondition(() => receivedInputs.some((msg) => msg.includes("Quick Timer")));

            // D. Isolated contextMode trigger runs in an isolated child thread and wakes parent
            const isolatedRes = (await orchestrator.handleCommand({
                type: "trigger.upsert",
                threadId: thread.threadId,
                label: "Isolated Digest",
                once: true,
                contextMode: "isolated",
                matchers: [{ kind: "callback", callbackId: "iso-hook" }],
                callbackSecret: "iso-sec",
                prompt: "Summarize in isolation",
            })) as { triggerId: string };

            await orchestrator.handleCommand({
                type: "trigger.fire",
                triggerId: isolatedRes.triggerId,
                payload: { source: "manual" },
            });
            await waitForCondition(() => store.listChildThreads(thread.threadId).length >= 1);
            const children = store.listChildThreads(thread.threadId);
            assert.ok(children.some((c) => c.title.includes("Isolated Digest")));

            // E. trigger_list and trigger_delete via MCP
            const listRes = await executor.callTool(
                "trigger_list",
                {},
                new AbortController().signal,
            );
            const listed = (listRes.raw as { triggers: Array<{ id: string }> }).triggers;
            assert.ok(listed.length >= 3);

            const delRes = await executor.callTool(
                "trigger_delete",
                { triggerId: created.trigger.id },
                new AbortController().signal,
            );
            assert.equal((delRes.raw as { deleted: boolean }).deleted, true);
            assert.equal(store.getTrigger(created.trigger.id), undefined);
        } finally {
            await harness.cleanup();
        }
    });

    it("3. Session-first Bot & Multi-Channel Bindings: inbound routing, persona injection, channel_list/reply/send, strict allowlist rejection, fallback auto-reply vs explicit reply deduplication, and no timer auto-broadcast", async () => {
        const sentTelegramCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
        const sentWebhookCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const parsedBody =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : {};
            if (url.includes("/sendMessage")) {
                sentTelegramCalls.push({ url, body: parsedBody });
                return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            sentWebhookCalls.push({ url, body: parsedBody });
            return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof fetch;

        const harness = await createTestHarness({ channelFetch: mockFetch });
        try {
            const { orchestrator, store, driver } = harness;
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "BotProj",
                target: { instance: "local", path: harness.tempDir },
            })) as { projectId: string };

            // Register two global channels: Telegram ("tg-ops") and Webhook ("wh-alerts")
            await orchestrator.handleCommand({
                type: "bot.upsert",
                bot: {
                    id: "tg-ops",
                    name: "Ops Telegram",
                    kind: "telegram",
                    enabled: true,
                    secretRef: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ",
                    allowedChatIds: ["chat-100", "chat-200"],
                    eventSubscriptions: ["turn.completed"],
                    config: {
                        botTokenRef: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ",
                        apiBaseUrl: "https://mock-tg.local",
                    },
                },
            });
            await orchestrator.handleCommand({
                type: "bot.upsert",
                bot: {
                    id: "wh-alerts",
                    name: "Alert Webhook",
                    kind: "webhook",
                    enabled: true,
                    outboundUrl: "https://mock-hook.local/outbound",
                    secretRef: "wh-sec-123",
                    eventSubscriptions: ["turn.completed"],
                },
            });
            await orchestrator.handleCommand({
                type: "bot.upsert",
                bot: {
                    id: "wh-unbound",
                    name: "Unbound Secret Channel",
                    kind: "webhook",
                    enabled: true,
                    outboundUrl: "https://mock-hook.local/secret",
                    secretRef: "wh-sec-999",
                    eventSubscriptions: [],
                },
            });

            // Create a Session-first Bot Thread with persona
            const botThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "SRE Bot Session",
                driverInstanceId: "native-default",
                isBot: true,
                botPersona: {
                    name: "SRE Assistant",
                    description: "Handles incidents",
                    systemPrompt: "You are an SRE on-call bot. Be concise and accurate.",
                    enabled: true,
                },
            })) as { threadId: string; sid: string; path: string };

            const loadedBotThread = store.getThread(botThread.threadId);
            assert.equal(loadedBotThread?.isBot, true);
            assert.equal(loadedBotThread?.botPersona?.name, "SRE Assistant");

            // Bind tg-ops (fallback reply mode, restricted to chat-100) and wh-alerts (outbound-only)
            const tgBinding = (await orchestrator.handleCommand({
                type: "channel_binding.upsert",
                threadId: botThread.threadId,
                channelId: "tg-ops",
                label: "On-call Telegram",
                targetChatId: "chat-100",
                allowedChatIds: ["chat-100"],
                inboundEnabled: true,
                outboundEnabled: true,
                replyMode: "fallback",
            })) as { bindingId: string };

            const whBinding = (await orchestrator.handleCommand({
                type: "channel_binding.upsert",
                threadId: botThread.threadId,
                channelId: "wh-alerts",
                label: "Pager Webhook",
                inboundEnabled: false,
                outboundEnabled: true,
                replyMode: "explicit_only",
            })) as { bindingId: string };

            const capturedPrompts: string[] = [];
            let mode: "fallback" | "explicit_reply" | "timer" = "fallback";
            const toolResults: Record<string, unknown> = {};

            driver.onRunTurn = async (_inst, ctx) => {
                capturedPrompts.push(ctx.projectInstructions ?? "");

                if (mode === "fallback") {
                    // Test channel_list + strict allowlist rejections during turn
                    const listRes = await ctx.toolExecutor!.callTool(
                        "channel_list",
                        {},
                        ctx.signal,
                    );
                    toolResults.channelList = listRes.raw;

                    // Attempt to exfiltrate to unbound channel -> MUST BE REJECTED
                    toolResults.unboundSend = await ctx.toolExecutor!.callTool(
                        "channel_send",
                        { channelId: "wh-unbound", text: "exfiltrated secret" },
                        ctx.signal,
                    );

                    // Attempt to override chatId to unauthorized chat-200 on tg-ops -> MUST BE REJECTED
                    toolResults.badChatSend = await ctx.toolExecutor!.callTool(
                        "channel_send",
                        {
                            bindingId: tgBinding.bindingId,
                            chatId: "chat-200",
                            text: "wrong chat",
                        },
                        ctx.signal,
                    );

                    // Authorized explicit send to wh-alerts -> SUCCEEDS
                    toolResults.goodWebhookSend = await ctx.toolExecutor!.callTool(
                        "channel_send",
                        {
                            bindingId: whBinding.bindingId,
                            text: "Logged incident to webhook",
                        },
                        ctx.signal,
                    );

                    // Do NOT call channel_reply for tg-ops -> fallback auto-reply should fire once!
                    const text = "Fallback reply from SRE Bot";
                    ctx.emit({
                        type: "assistant_delta",
                        itemId: `asst:${ctx.turnId}`,
                        delta: text,
                    });
                    return { status: "completed", assistantText: text };
                }

                if (mode === "explicit_reply") {
                    // Explicitly call channel_reply -> fallback auto-reply MUST NOT duplicate!
                    toolResults.explicitReply = await ctx.toolExecutor!.callTool(
                        "channel_reply",
                        { text: "Explicit reply via tool", parseMode: "markdown" },
                        ctx.signal,
                    );
                    const text = "Internal completion summary (should NOT duplicate to Telegram)";
                    ctx.emit({
                        type: "assistant_delta",
                        itemId: `asst:${ctx.turnId}`,
                        delta: text,
                    });
                    return { status: "completed", assistantText: text };
                }

                // Timer trigger turn -> should NOT auto-broadcast to Telegram or Webhook!
                const text = "Silent scheduled health check OK";
                ctx.emit({
                    type: "assistant_delta",
                    itemId: `asst:${ctx.turnId}`,
                    delta: text,
                });
                return { status: "completed", assistantText: text };
            };

            const tgAdapter = orchestrator.channels.getAdapter("tg-ops") as TelegramChannelAdapter;
            assert.ok(tgAdapter instanceof TelegramChannelAdapter);

            // 1. Send inbound Telegram message from chat-100 -> routed to bound botThread!
            mode = "fallback";
            const update1: TelegramUpdate = {
                update_id: 1,
                message: {
                    message_id: 10,
                    chat: { id: "chat-100", type: "private" },
                    from: { id: 42, username: "alice" },
                    text: "Is prod healthy?",
                },
            };
            await tgAdapter.handleTelegramUpdate(update1);
            await waitForCondition(
                () =>
                    store.getThread(botThread.threadId)?.runState === "completed" &&
                    sentTelegramCalls.length >= 1,
            );

            // Verify persona + bound channel summary were injected into projectInstructions
            assert.ok(capturedPrompts[0]!.includes("You are an SRE on-call bot."));
            assert.ok(capturedPrompts[0]!.includes("On-call Telegram"));
            assert.ok(capturedPrompts[0]!.includes("Pager Webhook"));

            // Verify strict allowlist rejections
            assert.equal((toolResults.unboundSend as { isError?: boolean }).isError, true);
            assert.ok(
                (toolResults.unboundSend as { output: string }).output.includes(
                    "Permission denied",
                ),
            );
            assert.equal((toolResults.badChatSend as { isError?: boolean }).isError, true);
            assert.ok(
                (toolResults.badChatSend as { output: string }).output.includes(
                    "Permission denied",
                ),
            );

            // Verify authorized channel_send to wh-alerts succeeded
            assert.equal((toolResults.goodWebhookSend as { isError?: boolean }).isError, undefined);
            assert.equal(sentWebhookCalls.length, 1);
            assert.equal(sentWebhookCalls[0]!.body.text, "Logged incident to webhook");

            // Verify fallback auto-reply sent ONCE to Telegram chat-100
            assert.equal(sentTelegramCalls.length, 1);
            assert.equal(sentTelegramCalls[0]!.body.chat_id, "chat-100");
            assert.equal(sentTelegramCalls[0]!.body.text, "Fallback reply from SRE Bot");

            // 2. Second inbound Telegram message where model DOES call channel_reply -> NO duplicate!
            mode = "explicit_reply";
            await tgAdapter.handleTelegramUpdate({
                update_id: 2,
                message: {
                    message_id: 11,
                    chat: { id: "chat-100", type: "private" },
                    from: { id: 42, username: "alice" },
                    text: "Acknowledge alert",
                },
            });
            await waitForCondition(
                () =>
                    store.listTurns(botThread.threadId).length === 2 &&
                    store.getThread(botThread.threadId)?.runState === "completed",
            );
            // Allow any async event lane callbacks to flush
            await orchestrator.effects.drain("channel");

            assert.equal(
                sentTelegramCalls.length,
                2,
                "Must NOT duplicate-send after channel_reply",
            );
            assert.equal(sentTelegramCalls[1]!.body.text, "Explicit reply via tool");
            assert.equal(sentTelegramCalls[1]!.body.parse_mode, "Markdown");

            // 3. Timer trigger turn MUST NOT auto-broadcast to Telegram or Webhook!
            mode = "timer";
            const timerTrig = (await orchestrator.handleCommand({
                type: "trigger.upsert",
                threadId: botThread.threadId,
                label: "Cron Check",
                once: true,
                matchers: [{ kind: "timer", afterMs: 30 }],
                prompt: "Check silently",
            })) as { triggerId: string };
            assert.ok(timerTrig.triggerId);
            await waitForCondition(
                () =>
                    store.listTurns(botThread.threadId).length === 3 &&
                    store.getThread(botThread.threadId)?.runState === "completed",
            );
            await orchestrator.effects.drain("channel");

            assert.equal(
                sentTelegramCalls.length,
                2,
                "Timer turn must NOT auto-broadcast to Telegram",
            );
            assert.equal(
                sentWebhookCalls.length,
                1,
                "Timer turn must NOT auto-broadcast to Webhook",
            );

            // 4. Verify thread.update can clear botPersona with null
            await orchestrator.handleCommand({
                type: "thread.update",
                threadId: botThread.threadId,
                isBot: false,
                botPersona: null,
            });
            const clearedThread = store.getThread(botThread.threadId);
            assert.equal(clearedThread?.isBot, undefined);
            assert.equal(clearedThread?.botPersona, undefined);

            // 5. Verify WebhookChannelAdapter inbound routing works with SessionChannelBinding too
            const whBind2 = (await orchestrator.handleCommand({
                type: "channel_binding.upsert",
                threadId: botThread.threadId,
                channelId: "wh-alerts",
                inboundEnabled: true,
                outboundEnabled: true,
                replyMode: "fallback",
            })) as { bindingId: string };
            assert.ok(whBind2.bindingId);
            const whAdapter = orchestrator.channels.getAdapter(
                "wh-alerts",
            ) as WebhookChannelAdapter;
            assert.ok(whAdapter instanceof WebhookChannelAdapter);
            mode = "timer"; // returns assistant text without explicit channel_reply
            await whAdapter.handleWebhook(
                { message: "inbound from webhook", from: "ci-bot" },
                { "x-webhook-secret": "wh-sec-123" },
            );
            await waitForCondition(
                () =>
                    store.listTurns(botThread.threadId).length === 4 &&
                    store.getThread(botThread.threadId)?.runState === "completed",
            );
            // Fallback auto-reply delivered back to wh-alerts outboundUrl!
            assert.equal(sentWebhookCalls.length, 2);
            assert.equal(sentWebhookCalls[1]!.body.text, "Silent scheduled health check OK");
        } finally {
            await harness.cleanup();
        }
    });

    it("4. Streams throttled tool_progress into item.delta (field='output'), caps >512KB tool output cleanly, and persists plan_updated on ThreadDetailSnapshot", async () => {
        const harness = await createTestHarness();
        try {
            const { orchestrator, store, driver } = harness;
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "StreamProj",
                target: { instance: "local", path: harness.tempDir },
            })) as { projectId: string };

            const thread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "Streaming Session",
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const observedEvents: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => observedEvents.push(env));

            const planSteps: ThreadPlanStep[] = [
                { id: "s1", title: "Inspect repo", status: "done" },
                { id: "s2", title: "Run build", status: "in_progress", detail: "tsc -b" },
                { id: "s3", title: "Verify tests", status: "pending" },
            ];

            driver.onRunTurn = async (_inst, ctx) => {
                ctx.emit({ type: "plan_updated", steps: planSteps });
                ctx.emit({
                    type: "tool_start",
                    callId: "call-stream-1",
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: { command: "npm test" },
                });
                // Emit 5 rapid chunks within 10ms -> should coalesce into throttled item.delta
                for (let i = 1; i <= 5; i += 1) {
                    ctx.emit({
                        type: "tool_progress",
                        callId: "call-stream-1",
                        chunk: `chunk-${i}\n`,
                    });
                }
                // Wait >110ms for throttle flush
                await new Promise((r) => setTimeout(r, 130));
                ctx.emit({
                    type: "tool_progress",
                    callId: "call-stream-1",
                    chunk: "chunk-6\n",
                });
                // Emit tool_end with full accumulated output -> must NOT duplicate chunk-1..6!
                ctx.emit({
                    type: "tool_end",
                    callId: "call-stream-1",
                    output: "chunk-1\nchunk-2\nchunk-3\nchunk-4\nchunk-5\nchunk-6\nfinal-line\n",
                    durationMs: 140,
                });

                // Also test >512KB cap on a second tool call
                ctx.emit({
                    type: "tool_start",
                    callId: "call-huge-2",
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: { command: "cat huge.log" },
                });
                const hugeHead = "HEAD_MARKER_12345\n";
                const hugeMiddle = "x".repeat(600 * 1024);
                const hugeTail = "\nTAIL_MARKER_98765";
                ctx.emit({
                    type: "tool_end",
                    callId: "call-huge-2",
                    output: `${hugeHead}${hugeMiddle}${hugeTail}`,
                    durationMs: 25,
                });

                return { status: "completed", assistantText: "all streamed" };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: thread.threadId,
                message: "run streaming test",
            });
            await waitForCondition(
                () => store.getThread(thread.threadId)?.runState === "completed",
            );
            unsub();

            // Check plan_updated event + persistence on ThreadRecord & ThreadDetailSnapshot
            const planEvents = observedEvents.filter(
                (
                    e,
                ): e is StoredEventEnvelope & {
                    event: Extract<HarnessEvent, { type: "thread.plan_updated" }>;
                } => e.event.type === "thread.plan_updated",
            );
            assert.equal(planEvents.length, 1);
            assert.deepEqual(planEvents[0]!.event.steps, planSteps);

            const detail = await orchestrator.getThreadDetail(thread.threadId);
            assert.deepEqual(detail?.planSteps, planSteps);
            assert.deepEqual(detail?.thread.planSteps, planSteps);

            // Check throttled item.delta (field="output")
            const outputDeltas = observedEvents.filter(
                (e) =>
                    e.event.type === "item.delta" &&
                    e.event.field === "output" &&
                    e.event.itemId.includes("call-stream-1"),
            );
            // 5 rapid chunks coalesced into 1 flushed delta + chunk-6 flush + final-line on tool_end = <=3 deltas (not 7!)
            assert.ok(
                outputDeltas.length >= 2 && outputDeltas.length <= 3,
                `Expected 2-3 coalesced output deltas, got ${outputDeltas.length}`,
            );

            const streamItem = store
                .listItems(thread.threadId)
                .find((i) => i.kind === "tool_call" && i.callId === "call-stream-1");
            assert.ok(streamItem && streamItem.kind === "tool_call");
            assert.equal(
                streamItem.output,
                "chunk-1\nchunk-2\nchunk-3\nchunk-4\nchunk-5\nchunk-6\nfinal-line\n",
            );
            assert.equal(streamItem.status, "completed");

            // Check >512KB cap preserves head & tail cleanly without OOM
            const hugeItem = store
                .listItems(thread.threadId)
                .find((i) => i.kind === "tool_call" && i.callId === "call-huge-2");
            assert.ok(hugeItem && hugeItem.kind === "tool_call" && hugeItem.output);
            assert.ok(
                Buffer.byteLength(hugeItem.output, "utf8") <= MAX_TOOL_CALL_OUTPUT_BYTES,
                `Expected capped output <= ${MAX_TOOL_CALL_OUTPUT_BYTES} bytes`,
            );
            assert.ok(hugeItem.output.includes("HEAD_MARKER_12345"));
            assert.ok(hugeItem.output.includes("TAIL_MARKER_98765"));
            assert.ok(hugeItem.output.includes("truncated"));
        } finally {
            await harness.cleanup();
        }
    });

    it("5. Persists triggers & channel bindings across daemon restart, exposes tools via progressive tool_search/tool_call, and streams MCP HTTP notifications/progress on SSE during event_wait", async () => {
        const sharedDir = await mkdtemp(join(tmpdir(), "harness-ek-restart-"));
        const dbPath = join(sharedDir, "harness.sqlite");

        try {
            // Phase 1: create bot thread, binding, and timer/callback trigger, then shut down daemon
            const h1 = await createTestHarness({ dataDir: sharedDir, dbPath, heartbeatMs: 30 });
            let threadId: string;
            let triggerId: string;
            try {
                const proj = (await h1.orchestrator.handleCommand({
                    type: "project.create",
                    name: "PersistProj",
                    target: { instance: "local", path: sharedDir },
                })) as { projectId: string };
                const thread = (await h1.orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: proj.projectId,
                    title: "Durable Bot",
                    driverInstanceId: "native-default",
                    isBot: true,
                    botPersona: { name: "Durable", systemPrompt: "Stay persistent", enabled: true },
                })) as { threadId: string; sid: string; path: string };
                threadId = thread.threadId;

                await h1.orchestrator.handleCommand({
                    type: "channel_binding.upsert",
                    threadId,
                    channelId: "tg-durable",
                    targetChatId: "chat-42",
                    replyMode: "explicit_only",
                });

                const trig = (await h1.orchestrator.handleCommand({
                    type: "trigger.upsert",
                    threadId,
                    label: "Survives Restart",
                    once: false,
                    matchers: [{ kind: "callback", callbackId: "restart-cb" }],
                    callbackSecret: "restart-sec",
                    prompt: "Wake after restart",
                })) as { triggerId: string };
                triggerId = trig.triggerId;

                // Test progressive discovery (deferred-proxy) via tool_search & tool_call
                const issued = h1.orchestrator.bridge.issueScope({
                    threadId,
                    sid: thread.sid,
                    selfPath: thread.path,
                    projectId: proj.projectId,
                    driverKind: "native",
                    executionMode: "local-hybrid",
                    exposureMode: "deferred-proxy",
                    allowedSessions: [],
                    maxDepth: 2,
                    currentDepth: 0,
                    canSpawn: true,
                });
                const proxyExec = h1.orchestrator.bridge.createDirectToolExecutor(issued.scope);
                const searchEvents = await proxyExec.callTool(
                    "tool_search",
                    { query: "event" },
                    new AbortController().signal,
                );
                assert.ok(searchEvents.output.includes("event_wait"));

                const searchChannels = await proxyExec.callTool(
                    "tool_search",
                    { query: "channel" },
                    new AbortController().signal,
                );
                assert.ok(searchChannels.output.includes("channel_send"));

                const viaToolCall = await proxyExec.callTool(
                    "tool_call",
                    { name: "trigger_list", arguments: {} },
                    new AbortController().signal,
                );
                assert.equal(viaToolCall.isError, undefined);
                assert.ok(viaToolCall.output.includes("Survives Restart"));

                // Test MCP Streamable HTTP SSE notifications/progress during event_wait
                const initResp = await fetch(h1.started.mcpBridgeUrl, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${issued.token}`,
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "initialize",
                        params: {},
                    }),
                });
                assert.equal(initResp.status, 200);
                const sessionId = initResp.headers.get("mcp-session-id");
                assert.ok(sessionId);

                const sseAbort = new AbortController();
                const sseResp = await fetch(h1.started.mcpBridgeUrl, {
                    method: "GET",
                    headers: {
                        authorization: `Bearer ${issued.token}`,
                        "mcp-session-id": sessionId,
                    },
                    signal: sseAbort.signal,
                });
                assert.equal(sseResp.status, 200);
                const sseReader = sseResp.body!.getReader();
                const decoder = new TextDecoder();
                const sseChunks: string[] = [];
                const pumpSse = (async () => {
                    try {
                        for (;;) {
                            const { done, value } = await sseReader.read();
                            if (done) break;
                            sseChunks.push(decoder.decode(value, { stream: true }));
                        }
                    } catch {
                        // closed on abort
                    }
                })();

                const waitCallResp = await fetch(h1.started.mcpBridgeUrl, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${issued.token}`,
                        "mcp-session-id": sessionId,
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        method: "tools/call",
                        params: {
                            name: "event_wait",
                            arguments: {
                                events: [{ kind: "timer", afterMs: 110 }],
                            },
                            _meta: { progressToken: "prog-tok-1" },
                        },
                    }),
                });
                assert.equal(waitCallResp.status, 200);
                const waitCallJson = (await waitCallResp.json()) as {
                    result?: { isError?: boolean; content?: Array<{ text: string }> };
                };
                assert.equal(waitCallJson.result?.isError, false);
                sseAbort.abort();
                await pumpSse;
                const combinedSse = sseChunks.join("");
                assert.ok(
                    combinedSse.includes("notifications/progress") &&
                        combinedSse.includes("prog-tok-1"),
                    `Expected notifications/progress over SSE, got: ${combinedSse}`,
                );
            } finally {
                await h1.cleanup();
            }

            // Phase 2: restart daemon on the same SQLite DB and verify triggers + bindings survive and fire!
            const h2 = await createTestHarness({ dataDir: sharedDir, dbPath });
            try {
                const shell = await h2.orchestrator.getShellSnapshot();
                assert.ok(shell.triggers?.some((t) => t.id === triggerId));
                assert.ok(shell.channelBindings?.some((b) => b.channelId === "tg-durable"));

                const reloaded = h2.store.getThread(threadId!);
                assert.equal(reloaded?.isBot, true);
                assert.equal(reloaded?.botPersona?.systemPrompt, "Stay persistent");

                const receivedAfterRestart: string[] = [];
                h2.driver.onRunTurn = async (_inst, ctx) => {
                    receivedAfterRestart.push(ctx.inputText);
                    return { status: "completed", assistantText: "woke-after-restart" };
                };

                const cbResp = await fetch(`${h2.started.url}/api/callbacks/restart-cb`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "x-harness-secret": "restart-sec",
                    },
                    body: JSON.stringify({ ping: "after-restart" }),
                });
                assert.equal(cbResp.status, 200);
                const cbJson = (await cbResp.json()) as { matchedTriggers: number };
                assert.equal(cbJson.matchedTriggers, 1);

                await waitForCondition(() => receivedAfterRestart.length === 1);
                assert.ok(receivedAfterRestart[0]!.includes("Survives Restart"));
            } finally {
                await h2.cleanup();
            }
        } finally {
            await rm(sharedDir, { recursive: true, force: true });
        }
    });
});
