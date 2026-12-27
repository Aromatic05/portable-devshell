import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
    BotConfigRecord,
    BotStatusEntry,
    EventWaitResult,
    HarnessCommand,
    JsonObject,
    JsonValue,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";

import {
    BUILTIN_BOT_ADAPTERS,
    ChannelManager,
    EffectWorker,
    EventStore,
    TelegramChannelAdapter,
    WebhookChannelAdapter,
    computeNextCronFireAt,
    markdownToTelegramHtml,
    splitTelegramMessage,
    type TelegramUpdate,
} from "../src/index.js";

import {
    createDaemonHarness,
    createMockDriver,
    deq,
    eq,
    getJson,
    isOrchCode,
    jsonRes,
    mkDirect,
    mkSampleThread,
    ok,
    postJson,
    postMcpRpc,
    rejects,
    sleep,
    waitFor,
    waitForTurn,
} from "./DaemonTestSupport.js";

const tgMsg = (id: number, chatId: string | number, text: string): TelegramUpdate => ({
    update_id: id,
    message: {
        message_id: id + 10,
        chat: { id: chatId, type: "private" },
        from: { id: 42, username: "alice" },
        text,
    },
});

describe("EventKernel, Persistent Triggers, Session-first Bot & Channel Adapters", () => {
    it("1. event_wait sync blocks on timer, callback, agent, task (pattern + exit), match='all', abort, heartbeat, & cron", async (t) => {
        let polls = 0;
        const driver = createMockDriver("native");
        const h = await createDaemonHarness(t, {
            drivers: [driver],
            orchestrator: {
                eventWaitHeartbeatMs: 35,
                taskPollInitialMs: 20,
                taskPollMaxMs: 60,
                taskInspector: async ({ taskId }) => {
                    polls += 1;
                    if (taskId === "task-pattern")
                        return polls === 1
                            ? { status: "running", output: "booting...\n" }
                            : { status: "running", output: "READY on http://127.0.0.1:3000\n" };
                    if (taskId === "task-exit")
                        return polls < 2
                            ? { status: "running", output: "compiling..." }
                            : { status: "exited", exitCode: 0, output: "ok" };
                    return { status: "running", output: "" };
                },
            },
            server: true,
        });
        const pid = await h.mkProj("EKProj");
        const main = await h.mkThread(pid);
        const worker = await h.mkThread(pid, { parentThreadId: main.threadId, name: "worker" });
        const { exec } = mkDirect(h.orch, main, pid, { exposureMode: "eager" });
        const sig = new AbortController().signal;
        const waitEv = async (args: JsonObject, s = sig, cb?: (c: string) => void) =>
            (await exec.callTool("event_wait", args, s, cb)).raw as unknown as EventWaitResult;
        const names = (await exec.listTools()).map((x) => x.name);
        for (const tn of ["event_wait", "trigger_manage", "channel"]) ok(names.includes(tn));
        const hbs: string[] = [];
        const tData = await waitEv(
            { events: [{ kind: "timer", afterMs: 110 }], match: "any" },
            sig,
            (c) => hbs.push(c),
        );
        ok(tData.matched && tData.events[0]?.kind === "timer" && hbs.length >= 2);
        polls = 0;
        const pData = await waitEv({
            events: [
                {
                    kind: "task",
                    taskId: "task-pattern",
                    on: "pattern",
                    pattern: "READY on http://127\\.0\\.0\\.1:\\d+",
                },
            ],
            timeoutMs: 2_000,
        });
        ok(pData.matched && pData.events[0]?.sourceId === "task-pattern");
        polls = 0;
        const eData = await waitEv({
            events: [{ kind: "task", taskId: "task-exit", on: "exit" }],
            timeoutMs: 2_000,
        });
        ok(eData.matched && eData.events[0]?.summary.includes("exitCode=0"));
        driver.onRunTurn = async (_i, ctx) => {
            await sleep(40);
            return { status: "completed", assistantText: `done:${ctx.inputText}` };
        };
        const allP = waitEv({
            events: [
                { kind: "callback", callbackId: "ci-42" },
                { kind: "agent", agent: "worker", on: "completed" },
            ],
            match: "all",
            timeoutMs: 3_000,
        });
        await h.sendWait(worker.threadId, "run tests");
        const cb = await postJson(`${h.started!.url}/api/callbacks/ci-42`, { status: "green" });
        deq([cb.status, cb.json.matchedWaiters], [200, 1]);
        const allData = await allP;
        ok(allData.matched && allData.pendingCount === 0);
        deq(new Set(allData.events.map((e) => e.kind)), new Set(["agent", "callback"]));
        const ac = new AbortController();
        const abP = waitEv(
            { events: [{ kind: "callback", callbackId: "never" }], timeoutMs: 10_000 },
            ac.signal,
        );
        setTimeout(() => ac.abort(), 40);
        const ab = await abP;
        deq([ab.matched, ab.aborted, ab.pendingCount], [false, true, 1]);
        const nextCron = computeNextCronFireAt(
            "*/15 * * * *",
            Date.parse("2026-06-15T10:07:30.000Z"),
        )!;
        eq(new Date(nextCron).toISOString(), "2026-06-15T10:15:00.000Z");
    });

    it("2. trigger_manage async mailbox wakeups: secret auth, idle wakeup, once:true disable, busy followUp, timer, isolated, & CRUD", async (t) => {
        const driver = createMockDriver("native");
        const h = await createDaemonHarness(t, { drivers: [driver], server: true });
        const { store } = h;
        const url = h.started!.url;
        const pid = await h.mkProj("TriggerProj");
        const main = await h.mkThread(pid);
        const { exec } = mkDirect(h.orch, main, pid, { exposureMode: "eager" });
        const sig = new AbortController().signal;
        const rxInputs: string[] = [];
        let hold: (() => void) | undefined;
        driver.onRunTurn = async (_i, ctx) => {
            rxInputs.push(ctx.inputText);
            if (ctx.inputText === "long-work") await new Promise<void>((r) => (hold = r));
            return { status: "completed", assistantText: "ok" };
        };
        const cr = (
            await exec.callTool(
                "trigger_manage",
                {
                    action: "upsert",
                    label: "Deploy Hook",
                    once: true,
                    matchers: [{ kind: "callback", callbackId: "" }],
                    deliveryMode: "followUp",
                    prompt: "Inspect deploy",
                },
                sig,
            )
        ).raw as {
            trigger: { id: string };
            callbackId: string;
            callbackSecret: string;
            callbackPath: string;
        };
        ok(cr.callbackId.startsWith("cb_") && cr.callbackSecret.length >= 16);
        eq((await postJson(`${url}${cr.callbackPath}`, { v: 1 })).status, 401);
        eq(
            (await postJson(`${url}${cr.callbackPath}`, { v: 1 }, { "x-harness-secret": "wrong" }))
                .status,
            401,
        );
        const resOk = await postJson(
            `${url}${cr.callbackPath}`,
            { v: 1 },
            { "x-harness-secret": cr.callbackSecret },
        );
        deq([resOk.status, resOk.json.matchedTriggers], [200, 1]);
        await waitFor(() => rxInputs.length >= 1);
        ok(rxInputs[0]!.includes("Deploy Hook") && rxInputs[0]!.includes("Inspect deploy"));
        const tr = store.getTrigger(cr.trigger.id);
        deq([tr?.enabled, tr?.triggerCount], [false, 1]);
        const again = await getJson<{ matchedTriggers: number }>(
            `${url}${cr.callbackPath}?secret=${encodeURIComponent(cr.callbackSecret)}`,
        );
        eq(again.json.matchedTriggers, 0);
        await exec.callTool(
            "trigger_manage",
            {
                action: "upsert",
                label: "Alert Listener",
                once: false,
                matchers: [{ kind: "callback", callbackId: "alert-hook" }],
                callbackId: "alert-hook",
                callbackSecret: "alert-sec",
                deliveryMode: "followUp",
                prompt: "Triage",
            },
            sig,
        );
        await waitForTurn(store, main.threadId);
        await h.send(main.threadId, "long-work");
        await waitFor(() => hold !== undefined);
        eq(
            (
                await postJson(
                    `${url}/api/callbacks/alert-hook`,
                    { sev: "high" },
                    { authorization: "Bearer alert-sec" },
                )
            ).status,
            200,
        );
        await waitFor(() => store.listQueuedTurns(main.threadId).length === 1);
        hold!();
        await waitFor(
            () =>
                rxInputs.some((m) => m.includes("Alert Listener")) &&
                h.th(main.threadId)?.runState === "completed",
        );
        await h.run({
            type: "trigger.upsert",
            threadId: main.threadId,
            label: "Quick Timer",
            once: true,
            matchers: [{ kind: "timer", afterMs: 50 }],
            prompt: "Check",
        });
        await waitFor(() => rxInputs.some((m) => m.includes("Quick Timer")));
        const iso = await h.run<{ triggerId: string }>({
            type: "trigger.upsert",
            threadId: main.threadId,
            label: "Isolated Digest",
            once: true,
            contextMode: "isolated",
            matchers: [{ kind: "callback", callbackId: "iso-hook" }],
            callbackSecret: "iso-sec",
            prompt: "Sum",
        });
        await h.run({ type: "trigger.fire", triggerId: iso.triggerId, payload: { s: "manual" } });
        await waitFor(() =>
            store.listChildThreads(main.threadId).some((c) => c.title.includes("Isolated Digest")),
        );
        const listed = (await exec.callTool("trigger_manage", { action: "list" }, sig)).raw as {
            triggers: unknown[];
        };
        ok(listed.triggers.length >= 3);
        const del = (
            await exec.callTool(
                "trigger_manage",
                { action: "delete", triggerId: cr.trigger.id },
                sig,
            )
        ).raw as { deleted: boolean };
        deq([del.deleted, store.getTrigger(cr.trigger.id)], [true, undefined]);
    });

    it("3. Session-first Bot & Multi-Channel Bindings: inbound routing, persona, strict allowlist, reply dedup, & no timer broadcast", async (t) => {
        const [sentTg, sentWh] = [
            [] as Array<Record<string, unknown>>,
            [] as Array<Record<string, unknown>>,
        ];
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const u =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const body =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : {};
            if (u.includes("/sendMessage"))
                return (sentTg.push(body), jsonRes({ ok: true, result: { message_id: 1 } }));
            return (sentWh.push(body), jsonRes({ ok: true }));
        }) as typeof fetch;
        const driver = createMockDriver("native");
        const h = await createDaemonHarness(t, {
            drivers: [driver],
            orchestrator: { channelFetch: mockFetch },
        });
        const { orch, store } = h;
        const tgTok = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        const bots: Array<Extract<HarnessCommand, { type: "bot.upsert" }>["bot"]> = [
            {
                id: "tg-ops",
                name: "Ops TG",
                kind: "telegram",
                enabled: true,
                secretRef: tgTok,
                allowedChatIds: ["chat-100", "chat-200"],
                eventSubscriptions: ["turn.completed"],
                config: { botTokenRef: tgTok, apiBaseUrl: "https://mock-tg.local" },
            },
            {
                id: "wh-alerts",
                name: "Alerts",
                kind: "webhook",
                enabled: true,
                outboundUrl: "https://mock-hook.local/out",
                secretRef: "wh-sec-123",
                eventSubscriptions: ["turn.completed"],
            },
            {
                id: "wh-unbound",
                name: "Unbound",
                kind: "webhook",
                enabled: true,
                outboundUrl: "https://mock-hook.local/sec",
                secretRef: "wh-sec-999",
                eventSubscriptions: [],
            },
        ];
        for (const bot of bots) await h.run({ type: "bot.upsert", bot });
        const bot = await h.mkThread(await h.mkProj("BotProj"), {
            title: "SRE Bot",
            isBot: true,
            botPersona: {
                name: "SRE Assistant",
                systemPrompt: "You are an SRE on-call bot.",
                enabled: true,
            },
        });
        const tgBind = await h.run<{ bindingId: string }>({
            type: "channel_binding.upsert",
            threadId: bot.threadId,
            channelId: "tg-ops",
            label: "On-call Telegram",
            targetChatId: "chat-100",
            allowedChatIds: ["chat-100"],
            inboundEnabled: true,
            outboundEnabled: true,
            replyMode: "fallback",
        });
        const whBind = await h.run<{ bindingId: string }>({
            type: "channel_binding.upsert",
            threadId: bot.threadId,
            channelId: "wh-alerts",
            label: "Pager Webhook",
            inboundEnabled: false,
            outboundEnabled: true,
            replyMode: "explicit_only",
        });
        const prompts: string[] = [];
        let mode: "fallback" | "explicit" | "timer" = "fallback";
        const resMap: Record<string, { isError?: boolean; output: string }> = {};
        driver.onRunTurn = async (_i, ctx) => {
            prompts.push(ctx.projectInstructions ?? "");
            const tc = (n: string, a: JsonObject) => ctx.toolExecutor!.callTool(n, a, ctx.signal);
            if (mode === "fallback") {
                await tc("channel", { action: "list" });
                resMap.unbound = await tc("channel", {
                    action: "send",
                    channelId: "wh-unbound",
                    text: "x",
                });
                resMap.badChat = await tc("channel", {
                    action: "send",
                    bindingId: tgBind.bindingId,
                    chatId: "chat-200",
                    text: "x",
                });
                resMap.goodWh = await tc("channel", {
                    action: "send",
                    bindingId: whBind.bindingId,
                    text: "Logged incident",
                });
                return { status: "completed", assistantText: "Fallback reply" };
            }
            if (mode === "explicit") {
                await tc("channel", {
                    action: "reply",
                    text: "Explicit reply",
                    parseMode: "markdown",
                });
                return { status: "completed", assistantText: "Internal summary" };
            }
            return { status: "completed", assistantText: "Silent check OK" };
        };
        const tgAd = orch.channels.getAdapter("tg-ops") as TelegramChannelAdapter;
        const waitTurns = (n: number) =>
            waitFor(
                () =>
                    store.listTurns(bot.threadId).length === n &&
                    h.th(bot.threadId)?.runState === "completed",
            );
        await tgAd.handleTelegramUpdate(tgMsg(1, "chat-100", "Healthy?"));
        await waitFor(() => h.th(bot.threadId)?.runState === "completed" && sentTg.length >= 1);
        ok(
            prompts[0]!.includes("You are an SRE on-call bot.") &&
                prompts[0]!.includes("On-call Telegram") &&
                prompts[0]!.includes("Pager Webhook"),
        );
        ok(
            resMap.unbound?.isError &&
                resMap.unbound.output.includes("Permission denied") &&
                resMap.badChat?.isError &&
                resMap.goodWh?.isError === undefined,
        );
        deq([sentWh[0]?.text, sentTg[0]?.text], ["Logged incident", "Fallback reply"]);
        mode = "explicit";
        await tgAd.handleTelegramUpdate(tgMsg(2, "chat-100", "Ack"));
        await waitTurns(2);
        await orch.effects.drain("channel");
        deq([sentTg.length, sentTg[1]?.text, sentTg[1]?.parse_mode], [2, "Explicit reply", "HTML"]);
        mode = "timer";
        await h.run({
            type: "trigger.upsert",
            threadId: bot.threadId,
            label: "Cron",
            once: true,
            matchers: [{ kind: "timer", afterMs: 30 }],
            prompt: "Silent",
        });
        await waitTurns(3);
        await orch.effects.drain("channel");
        deq([sentTg.length, sentWh.length], [2, 1]);
        await h.run({
            type: "thread.update",
            threadId: bot.threadId,
            isBot: false,
            botPersona: null,
        });
        eq(h.th(bot.threadId)?.botPersona, undefined);
        await h.run({
            type: "channel_binding.upsert",
            threadId: bot.threadId,
            channelId: "wh-alerts",
            inboundEnabled: true,
            outboundEnabled: true,
            replyMode: "fallback",
        });
        await (orch.channels.getAdapter("wh-alerts") as WebhookChannelAdapter).handleWebhook(
            { message: "in wh", from: "ci" },
            { "x-webhook-secret": "wh-sec-123" },
        );
        await waitTurns(4);
        eq(sentWh[1]?.text, "Silent check OK");
    });

    it("4. Restart persistence for triggers & bindings, progressive discovery, & MCP SSE notifications/progress", async (t) => {
        const sharedDir = await mkdtemp(join(tmpdir(), "harness-ek-restart-"));
        const dbPath = join(sharedDir, "harness.sqlite");
        const h1 = await createDaemonHarness(t, {
            dataDir: sharedDir,
            dbPath,
            drivers: [createMockDriver("native")],
            orchestrator: { eventWaitHeartbeatMs: 30 },
            server: true,
        });
        const pid = await h1.mkProj("PersistProj", sharedDir);
        const bot = await h1.mkThread(pid, {
            isBot: true,
            botPersona: { name: "Durable", systemPrompt: "Stay persistent", enabled: true },
        });
        await h1.run({
            type: "channel_binding.upsert",
            threadId: bot.threadId,
            channelId: "tg-durable",
            targetChatId: "chat-42",
            replyMode: "explicit_only",
        });
        const { triggerId } = await h1.run<{ triggerId: string }>({
            type: "trigger.upsert",
            threadId: bot.threadId,
            label: "Survives Restart",
            once: false,
            matchers: [{ kind: "callback", callbackId: "restart-cb" }],
            callbackSecret: "restart-sec",
            prompt: "Wake",
        });
        const { token, exec: pExec } = mkDirect(h1.orch, bot, pid, {
            exposureMode: "deferred-proxy",
        });
        const sig = new AbortController().signal;
        ok(
            (await pExec.callTool("tool_search", { query: "event" }, sig)).output.includes(
                "event_wait",
            ),
        );
        ok(
            (await pExec.callTool("tool_search", { query: "channel" }, sig)).output.includes(
                '"channel"',
            ),
        );
        ok(
            (
                await pExec.callTool(
                    "tool_call",
                    { name: "trigger_manage", arguments: { action: "list" } },
                    sig,
                )
            ).output.includes("Survives Restart"),
        );
        const mcp = h1.started!.mcpBridgeUrl;
        const sid = (await postMcpRpc(mcp, token, "initialize", {})).res.headers.get(
            "mcp-session-id",
        )!;
        const sseAbort = new AbortController();
        const reader = (
            await fetch(mcp, {
                headers: { authorization: `Bearer ${token}`, "mcp-session-id": sid },
                signal: sseAbort.signal,
            })
        ).body!.getReader();
        const chunks: string[] = [];
        const pump = (async () => {
            const dec = new TextDecoder();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(dec.decode(value, { stream: true }));
                }
            } catch {
                /* aborted */
            }
        })();
        const wCall = await postMcpRpc(
            mcp,
            token,
            "tools/call",
            {
                name: "event_wait",
                arguments: { events: [{ kind: "timer", afterMs: 110 }] },
                _meta: { progressToken: "prog-1" },
            },
            2,
            sid,
        );
        eq((wCall.body.result as { isError?: boolean }).isError, false);
        sseAbort.abort();
        await pump;
        const sseText = chunks.join("");
        ok(sseText.includes("notifications/progress") && sseText.includes("prog-1"));
        await h1.cleanup();
        const d2 = createMockDriver("native");
        const h2 = await createDaemonHarness(t, {
            dataDir: sharedDir,
            dbPath,
            drivers: [d2],
            server: true,
        });
        t.after(() => rm(sharedDir, { recursive: true, force: true }));
        const shell = await h2.orch.getShellSnapshot();
        ok(
            shell.triggers?.some((tr) => tr.id === triggerId) &&
                shell.channelBindings?.some((b) => b.channelId === "tg-durable"),
        );
        eq(h2.th(bot.threadId)?.botPersona?.systemPrompt, "Stay persistent");
        const cb = await postJson(
            `${h2.started!.url}/api/callbacks/restart-cb`,
            { ping: 1 },
            { "x-harness-secret": "restart-sec" },
        );
        eq(cb.json.matchedTriggers, 1);
        await waitFor(() => d2.receivedPrompts.length === 1);
        ok(d2.receivedPrompts[0]!.includes("Survives Restart"));
    });

    it("5. Bot CRUD, HTTP /api/bots & /api/webhooks/:id, Webhook recentDeliveries (cap 20), & TelegramChannelAdapter lifecycle", async (t) => {
        const whDesc = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "webhook");
        const tgDesc = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "telegram");
        ok(whDesc?.implemented && whDesc.configFields?.length === 0);
        ok(
            tgDesc?.implemented &&
                tgDesc.configFields?.some((f) => f.key === "botTokenRef") &&
                tgDesc.configFields?.some((f) => f.key === "apiBaseUrl") &&
                !tgDesc.configFields?.some((f) => f.key === "allowedChatIds"),
        );
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            server: true,
        });
        const { orch, store } = h;
        const url = h.started!.url;
        const wBots = h.watch("bots.updated");
        const pid = await h.mkProj("BotCrud");
        const snap0 = await orch.getShellSnapshot();
        ok(
            snap0.botAdapters?.some((a) => a.kind === "webhook" && a.implemented) &&
                snap0.botAdapters?.some((a) => a.kind === "discord" && !a.implemented),
        );
        const upWh = await h.run<{ botId: string; bots: BotStatusEntry[] }>({
            type: "bot.upsert",
            bot: {
                name: "CI Hook",
                kind: "webhook",
                enabled: true,
                defaultProjectId: pid,
                secretRef: "sec-42",
                eventSubscriptions: ["turn.completed", "approval.requested"],
            },
        });
        ok(
            upWh.bots.find((b) => b.config.id === upWh.botId)?.status === "running" &&
                wBots.list.length >= 1,
        );
        eq((await h.run<{ ok: boolean }>({ type: "bot.test", botId: upWh.botId })).ok, true);
        const upTg = await h.run<{ botId: string }>({
            type: "bot.upsert",
            bot: {
                name: "Ops TG",
                kind: "telegram",
                enabled: true,
                eventSubscriptions: ["turn.completed"],
                config: { botTokenRef: "MISSING_TG" },
            },
        });
        eq(
            (await h.run<{ status: string }>({ type: "bot.test", botId: upTg.botId })).status,
            "unconfigured",
        );
        const botsHttp = (
            await getJson<{ bots: BotStatusEntry[]; botAdapters: unknown[] }>(`${url}/api/bots`)
        ).json;
        ok(botsHttp.bots.length === 2 && botsHttp.botAdapters.length >= 5);
        eq(
            (
                await postJson(
                    `${url}/api/webhooks/${upWh.botId}`,
                    { message: "hi" },
                    { "x-webhook-secret": "wrong" },
                )
            ).status,
            403,
        );
        const good = await postJson<{ result: { threadId: string } }>(
            `${url}/api/webhooks/${upWh.botId}`,
            { message: "hello" },
            { "x-webhook-secret": "sec-42" },
        );
        eq(good.status, 200);
        await waitForTurn(store, good.json.result.threadId);
        const createdAt = (store.getBotConfig(upWh.botId) as BotConfigRecord).createdAt;
        await h.run({
            type: "bot.upsert",
            bot: {
                id: upWh.botId,
                name: "CI v2",
                kind: "webhook",
                enabled: true,
                defaultProjectId: pid,
                secretRef: "sec-42",
                eventSubscriptions: ["turn.completed"],
            },
        });
        eq((store.getBotConfig(upWh.botId) as BotConfigRecord).createdAt, createdAt);
        for (const [en, exp] of [
            [false, "stopped"],
            [true, "running"],
        ] as const) {
            await h.run({ type: "bot.set_enabled", botId: upWh.botId, enabled: en });
            eq(
                orch.channels.listBotStatuses().find((b) => b.config.id === upWh.botId)?.status,
                exp,
            );
        }
        const isNF = isOrchCode("bot.not_found");
        await rejects(
            () => h.run({ type: "bot.set_enabled", botId: "missing", enabled: true }),
            isNF,
        );
        await rejects(() => h.run({ type: "bot.test", botId: "missing" }), isNF);
        eq(
            (await h.run<{ deleted: boolean }>({ type: "bot.delete", botId: upWh.botId })).deleted,
            true,
        );
        const whStore = new EventStore({ dbPath: ":memory:", env: {} });
        const effects = new EffectWorker();
        t.after(async () => {
            await effects.close();
            whStore.close();
        });
        let outCode = 200;
        const whFetch = (async () => jsonRes({ ok: true }, outCode)) as unknown as typeof fetch;
        const mockDispatch = async (c: HarnessCommand): Promise<JsonValue> =>
            c.type === "thread.create" ? { threadId: "t1" } : { ok: true };
        const wh = new WebhookChannelAdapter({
            id: "wh-1",
            name: "Ring",
            outboundUrl: "https://hooks.test/d",
            secret: "top",
            defaultProjectId: "p1",
            eventSubscriptions: ["turn.completed"],
            fetch: whFetch,
        });
        await wh.start({ store: whStore, dispatchCommand: mockDispatch });
        await rejects(() => wh.handleWebhook({ message: "hi" }, { "x-webhook-secret": "wrong" }));
        for (let i = 0; i < 12; i += 1)
            await wh.handleWebhook(
                { threadId: "t1", message: `m-${i}` },
                { "x-webhook-secret": "top" },
            );
        const now = new Date().toISOString();
        for (let i = 0; i < 10; i += 1) {
            outCode = i === 9 ? 500 : 200;
            await wh.onEvent({
                eventLogId: "l1",
                seq: i + 1,
                timestamp: now,
                event: {
                    type: "turn.completed",
                    turn: {
                        id: `t-${i}`,
                        threadId: "t1",
                        state: "completed",
                        inputText: "hi",
                        mode: "followUp",
                        startedAt: now,
                    },
                },
            });
        }
        const m = wh.getMetrics();
        deq(
            [
                m.messagesIn,
                m.messagesOut,
                m.recentDeliveries?.length,
                m.recentDeliveries?.at(-1)?.statusCode,
            ],
            [12, 9, 20, 500],
        );
        const cm = new ChannelManager(whStore, effects, mockDispatch, {
            fetch: whFetch,
            disableTelegramPolling: true,
        });
        whStore.upsertBotConfig({
            id: "bot-h",
            name: "Hook",
            kind: "webhook",
            enabled: true,
            outboundUrl: "https://hooks.test/d",
            secretRef: "cm-sec",
            eventSubscriptions: ["turn.completed"],
            createdAt: now,
            updatedAt: now,
        });
        await cm.start();
        await cm.handleInboundWebhook(
            "bot-h",
            { threadId: "tc1", message: "hi" },
            { "x-webhook-secret": "cm-sec" },
        );
        eq(
            cm.listBotStatuses().find((b) => b.config.id === "bot-h")?.recentDeliveries?.[0]
                ?.direction,
            "in",
        );
        await cm.stop();
        const tgCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
        const tgFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const u = typeof input === "string" ? input : input.toString();
            const b =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : undefined;
            tgCalls.push({ url: u, ...(b ? { body: b } : {}) });
            return jsonRes(
                u.endsWith("/getMe")
                    ? { ok: true, result: { id: 999, is_bot: true, username: "harness_test_bot" } }
                    : { ok: true, result: { message_id: 1 } },
            );
        }) as unknown as typeof fetch;
        const unconf = new TelegramChannelAdapter({
            id: "tg-u",
            name: "U",
            botTokenRef: "MISSING",
            env: {},
            fetchImpl: tgFetch,
            disablePolling: true,
        });
        await unconf.start({ store: whStore, dispatchCommand: async () => ({ ok: true }) });
        eq((await unconf.test()).status, "unconfigured");
        const disp: HarnessCommand[] = [];
        const threads = new Map<string, ThreadRecord>();
        const tg = new TelegramChannelAdapter({
            id: "tg-1",
            name: "Ops TG",
            botTokenRef: "MY_TG",
            apiBaseUrl: "https://tg-mock.local",
            allowedChatIds: ["1001"],
            defaultProjectId: "p-tg",
            defaultApprovalProfile: "supervised",
            defaultExecutionMode: "local-hybrid",
            eventSubscriptions: ["turn.completed", "approval.requested"],
            env: { MY_TG: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345" },
            fetchImpl: tgFetch,
            disablePolling: true,
        });
        await tg.start({
            store: {
                ...whStore,
                getThread: (id: string) => threads.get(id),
                listProjects: () => [{ id: "p-tg" }],
                listItems: () => [],
            } as unknown as EventStore,
            dispatchCommand: async (c): Promise<JsonValue> => {
                disp.push(c);
                if (c.type === "thread.create") {
                    const tid = `tg-thread-${threads.size + 1}`;
                    threads.set(
                        tid,
                        mkSampleThread({
                            id: tid,
                            projectId: c.projectId,
                            origin: "bot",
                            runState: "running",
                        }),
                    );
                    return { threadId: tid };
                }
                return { ok: true };
            },
        });
        eq((await tg.test()).detail, "@harness_test_bot");
        await tg.handleTelegramUpdate(tgMsg(1, 9999, "intruder"));
        eq(disp.length, 0);
        await tg.handleTelegramUpdate(tgMsg(2, 1001, "First"));
        await tg.handleTelegramUpdate(tgMsg(3, 1001, "Second"));
        deq(
            [
                tg.getMappedThreadId("1001"),
                (disp[2] as Extract<HarnessCommand, { type: "thread.send" }>).threadId,
            ],
            ["tg-thread-1", "tg-thread-1"],
        );
        await tg.handleTelegramUpdate(tgMsg(4, 1001, "/status"));
        ok(String(tgCalls.at(-1)?.body?.text ?? "").includes("tg-thread-1"));
        const appr = {
            id: "appr-42",
            threadId: "tg-thread-1",
            threadPath: "/s/main",
            source: "bridge" as const,
            toolName: "ds_bash_run",
            summary: "test",
            status: "pending" as const,
            createdAt: now,
        };
        await tg.onEvent({
            eventLogId: "l",
            seq: 10,
            timestamp: now,
            event: { type: "approval.requested", approval: appr },
        });
        const kb = (
            tgCalls.at(-1)?.body?.reply_markup as {
                inline_keyboard: Array<Array<{ callback_data: string }>>;
            }
        )?.inline_keyboard;
        deq(
            kb?.[0]?.map((k) => k.callback_data),
            ["approve:appr-42", "approve_session:appr-42", "deny:appr-42"],
        );
        await tg.handleTelegramUpdate({
            update_id: 5,
            callback_query: {
                id: "cbq-1",
                message: { chat: { id: 1001 } },
                data: "approve_session:appr-42",
            },
        });
        deq(disp.at(-1), {
            type: "approval.resolve",
            approvalId: "appr-42",
            decision: "approve_session",
        });
        eq(tgCalls.at(-1)?.body?.callback_query_id, "cbq-1");
        await tg.handleTelegramUpdate(tgMsg(6, 1001, "/new"));
        eq(tg.getMappedThreadId("1001"), undefined);
        await tg.stop();
        eq(tg.getStatus().connected, false);
    });

    it("6. ScheduleMath (croner): DOM/DOW OR, */5 1-based DOM, 5/15 step, leap-day, named days, nicknames, IANA tz, @every, & invalid rejection", () => {
        const t0 = Date.parse("2026-06-15T10:00:00.000Z");
        const stepChain = (expr: string, startIso: string, count: number) => {
            const out: string[] = [];
            let cur = Date.parse(startIso);
            for (let i = 0; i < count; i += 1) {
                cur = computeNextCronFireAt(expr, cur, "UTC")!;
                out.push(new Date(cur).toISOString());
            }
            return out;
        };
        for (const [expr, start, expected] of [
            [
                "0 0 15 * 1",
                "2026-07-01T00:00:00.000Z",
                [
                    "2026-07-06T00:00:00.000Z",
                    "2026-07-13T00:00:00.000Z",
                    "2026-07-15T00:00:00.000Z",
                ],
            ],
            [
                "0 0 */5 * *",
                "2026-05-31T00:00:00.000Z",
                [
                    "2026-06-01T00:00:00.000Z",
                    "2026-06-06T00:00:00.000Z",
                    "2026-06-11T00:00:00.000Z",
                ],
            ],
            [
                "5/15 * * * *",
                "2026-06-15T10:00:00.000Z",
                ["2026-06-15T10:05:00.000Z", "2026-06-15T10:20:00.000Z"],
            ],
        ] as const)
            deq(stepChain(expr, start, expected.length), [...expected], expr);

        for (const [expr, fromMs, tz, expIso] of [
            [
                "0 0 29 2 *",
                Date.parse("2026-06-15T00:00:00.000Z"),
                "UTC",
                "2028-02-29T00:00:00.000Z",
            ],
            [
                "0 9 * * MON-FRI",
                Date.parse("2026-06-13T10:00:00.000Z"),
                "UTC",
                "2026-06-15T09:00:00.000Z",
            ],
            ["@daily", t0, "UTC", "2026-06-16T00:00:00.000Z"],
            ["@hourly", t0, "UTC", "2026-06-15T11:00:00.000Z"],
            ["@weekly", t0, "UTC", "2026-06-21T00:00:00.000Z"],
            [
                "0 9 * * *",
                Date.parse("2026-06-15T12:00:00.000Z"),
                "America/New_York",
                "2026-06-15T13:00:00.000Z",
            ],
        ] as const)
            eq(new Date(computeNextCronFireAt(expr, fromMs, tz)!).toISOString(), expIso, expr);

        eq(computeNextCronFireAt("@every 30s", t0), t0 + 30_000);
        eq(computeNextCronFireAt("@every 2d", t0), t0 + 2 * 86_400_000);

        for (const bad of [
            "",
            "not a cron",
            "* * *",
            "60 * * * *",
            "0 25 * * *",
            "0 0 32 * *",
            "*/0 * * * *",
            "5/0 * * * *",
            "/10 * * * *",
            "5-2 * * * *",
            "0 0 31 2 *",
            "@every 0s",
            "@every 5w",
            "2026-06-15T12:00:00Z",
        ])
            eq(computeNextCronFireAt(bad, t0, "UTC"), undefined, `expected reject: ${bad}`);
    });

    it("7. TelegramChannelAdapter (grammy): 4000-char splitting, safe HTML formatting & plain fallback, 429 retry_after, & long-polling lifecycle", async (t) => {
        const html = markdownToTelegramHtml(
            "**Alert**: check `x < y` in foo_bar_baz (2 * 3) & [docs](https://example.com)",
        );
        for (const sub of [
            "<b>Alert</b>",
            "<code>x &lt; y</code>",
            "foo_bar_baz",
            "2 * 3",
            "&amp;",
            '<a href="https://example.com">docs</a>',
        ])
            ok(html.includes(sub), `missing ${sub}`);

        const longText = `${"alpha ".repeat(700)}\n\n${"beta ".repeat(700)}`;
        const chunks = splitTelegramMessage(longText, 4_000);
        ok(
            chunks.length >= 2 &&
                chunks.every((c) => c.length <= 4_000) &&
                chunks.join("\n\n").includes("alpha") &&
                chunks.join("\n\n").includes("beta"),
        );

        const store = new EventStore({ dbPath: ":memory:", env: {} });
        t.after(() => store.close());
        const sentPayloads: Array<Record<string, unknown>> = [];
        let attempts429 = 0;
        let forceHtml400Once = false;
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const body =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : {};
            if (url.endsWith("/sendMessage")) {
                sentPayloads.push(body);
                if (attempts429 === 0 && body.text === "retry-me") {
                    attempts429 += 1;
                    return jsonRes(
                        {
                            ok: false,
                            error_code: 429,
                            description: "Too Many Requests: retry after 0",
                            parameters: { retry_after: 0 },
                        },
                        429,
                    );
                }
                if (forceHtml400Once && body.parse_mode === "HTML") {
                    forceHtml400Once = false;
                    return jsonRes(
                        {
                            ok: false,
                            error_code: 400,
                            description: "Bad Request: can't parse entities",
                        },
                        400,
                    );
                }
                return jsonRes({ ok: true, result: { message_id: sentPayloads.length } });
            }
            return jsonRes(
                url.endsWith("/getMe")
                    ? { ok: true, result: { id: 1, is_bot: true, username: "grammy_bot" } }
                    : { ok: true, result: true },
            );
        }) as typeof fetch;

        const tg = new TelegramChannelAdapter({
            id: "tg-grammy",
            name: "Grammy TG",
            botTokenRef: "TG_TOK",
            apiBaseUrl: "https://tg-mock.local",
            allowedChatIds: ["555"],
            env: { TG_TOK: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
            fetchImpl: mockFetch,
            disablePolling: true,
        });
        await tg.start({ store, dispatchCommand: async () => ({ ok: true }) });
        deq([(await tg.sendMessage("555", "retry-me")).ok, attempts429], [true, 1]);

        forceHtml400Once = true;
        sentPayloads.length = 0;
        eq((await tg.sendMessage("555", "**hello** _world_ foo_bar", "markdown")).ok, true);
        deq(
            [sentPayloads.map((p) => p.parse_mode), sentPayloads[1]?.text],
            [["HTML", undefined], "**hello** _world_ foo_bar"],
        );

        sentPayloads.length = 0;
        eq((await tg.sendMessage("555", longText)).ok, true);
        ok(
            sentPayloads.length >= 2 &&
                sentPayloads.every((p) => String(p.text ?? "").length <= 4_000),
        );
        await tg.stop();

        const dispatched: HarnessCommand[] = [];
        let getUpdatesCount = 0;
        const pollFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/getMe"))
                return jsonRes({ ok: true, result: { id: 2, is_bot: true, username: "poll_bot" } });
            if (url.endsWith("/deleteWebhook")) return jsonRes({ ok: true, result: true });
            if (url.endsWith("/getUpdates")) {
                if (++getUpdatesCount === 1)
                    return jsonRes({
                        ok: true,
                        result: [
                            {
                                update_id: 10,
                                message: {
                                    message_id: 100,
                                    date: 1700000000,
                                    chat: { id: 777, type: "private" },
                                    from: { id: 42, is_bot: false, first_name: "Alice" },
                                    text: "hello from polling",
                                },
                            },
                        ],
                    });
                return new Promise<Response>((resolve) => {
                    const sig = init?.signal;
                    const done = () => resolve(jsonRes({ ok: true, result: [] }));
                    if (sig?.aborted) done();
                    else sig?.addEventListener("abort", done, { once: true });
                });
            }
            return jsonRes({ ok: true, result: { message_id: 1 } });
        }) as typeof fetch;

        const pollingTg = new TelegramChannelAdapter({
            id: "tg-poll",
            name: "Polling TG",
            botTokenRef: "TG_TOK",
            apiBaseUrl: "https://tg-poll.local",
            allowedChatIds: ["777"],
            defaultProjectId: "p-poll",
            env: { TG_TOK: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
            fetchImpl: pollFetch,
            disablePolling: false,
            pollTimeoutSeconds: 1,
        });
        await pollingTg.start({
            store: {
                ...store,
                getThread: () => undefined,
                listProjects: () => [{ id: "p-poll" }],
                listItems: () => [],
            } as unknown as EventStore,
            dispatchCommand: async (cmd): Promise<JsonValue> => {
                dispatched.push(cmd);
                return cmd.type === "thread.create" ? { threadId: "poll-t1" } : { ok: true };
            },
        });
        await waitFor(() => dispatched.some((c) => c.type === "thread.send"));
        eq(
            (
                dispatched.find((c) => c.type === "thread.send") as Extract<
                    HarnessCommand,
                    { type: "thread.send" }
                >
            ).message,
            "hello from polling",
        );
        await pollingTg.stop();
        eq(pollingTg.getStatus().connected, false);
    });
});
