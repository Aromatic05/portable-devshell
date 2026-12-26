import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import type { BridgeToolSurface } from "@portable-devshell/harness-bridge-devshell";
import type {
    BotStatusEntry,
    DiffFileRecord,
    DriverCapabilities,
    DriverInstanceConfig,
    GlobalSettings,
    HarnessCommand,
    JsonValue,
    StoredEventEnvelope,
    ThreadRecord,
    VcsMutationResult,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import {
    NativeDriver,
    buildNativeSystemPrompt,
    type CompiledMessage,
    type ModelChannel,
    type ModelStreamChunk,
} from "@portable-devshell/harness-driver-native";

import {
    BUILTIN_BOT_ADAPTERS,
    ChannelManager,
    EffectWorker,
    EventStore,
    HarnessDaemonServer,
    HarnessOrchestrator,
    ScopedMcpBridge,
    TelegramChannelAdapter,
    WebhookChannelAdapter,
    type BridgeScopeGrant,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
    const res = await execFileAsync("git", [...args], { cwd });
    return String(res.stdout ?? "");
}

function createFakeToolSurface(toolNames: readonly string[]): BridgeToolSurface {
    const tools = toolNames.map((name) => ({
        name,
        description: `Fake ${name}`,
        inputSchema: { type: "object", properties: {} },
    }));
    return {
        tools,
        callTool: async () => ({ text: "ok", isError: false }),
    } as unknown as BridgeToolSurface;
}

describe("Wave 6 Dogfood Upgrade (Backend)", () => {
    it("1. Persists enableProgrammaticToolCalling, promotes ds_code_eval in ScopedMcpBridge, and adds PTC guidance in NativeDriver / SystemPrompt", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave6-ptc-"));
        try {
            const dbPath = join(tempRoot, "harness.db");
            const store1 = new EventStore({ dbPath, env: {} });
            assert.equal(store1.getGlobalSettings().enableProgrammaticToolCalling, false);

            const orchestrator = new HarnessOrchestrator({
                store: store1,
                dataDir: tempRoot,
                autoBackgroundRefresh: false,
            });

            // Reject non-boolean via command validation
            await assert.rejects(
                async () => {
                    await orchestrator.handleCommand({
                        type: "settings.update",
                        patch: { enableProgrammaticToolCalling: "yes" as unknown as boolean },
                    });
                },
                (err: unknown) =>
                    err instanceof Error && err.message.includes("enableProgrammaticToolCalling"),
            );

            // Persist true and verify hydration after reopening store
            const updated = (await orchestrator.handleCommand({
                type: "settings.update",
                patch: { enableProgrammaticToolCalling: true },
            })) as unknown as { settings: GlobalSettings };
            assert.equal(updated.settings.enableProgrammaticToolCalling, true);
            await orchestrator.close();
            store1.close();

            const store2 = new EventStore({ dbPath, env: {} });
            assert.equal(store2.getGlobalSettings().enableProgrammaticToolCalling, true);

            // ScopedMcpBridge promotes ds_code_eval into direct tools in deferred-proxy mode when PTC is true
            const bridge = new ScopedMcpBridge({
                store: store2,
                spawnAgent: async () => {
                    throw new Error("unused");
                },
                interactAgent: async () => {
                    throw new Error("unused");
                },
                manageAgent: async () => {
                    throw new Error("unused");
                },
                upsertMemory: async () => {
                    throw new Error("unused");
                },
                postBoard: async () => {
                    throw new Error("unused");
                },
            });

            const toolSurface = createFakeToolSurface([
                "ds_file_read",
                "ds_file_edit",
                "ds_file_glob",
                "ds_file_grep",
                "ds_bash_run",
                "ds_code_eval",
                "ds_task_inspect",
            ]);

            const baseScope: BridgeScopeGrant = {
                threadId: "t-ptc",
                sid: "s-ptc",
                selfPath: "/s-ptc/main",
                projectId: "p-ptc",
                driverKind: "native",
                executionMode: "local-hybrid",
                exposureMode: "deferred-proxy",
                approvalProfile: "workspace-auto",
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
                toolSurface,
            };

            const withoutPtc = bridge
                .listToolsForScope({ ...baseScope, enableProgrammaticToolCalling: false })
                .map((t) => t.name);
            assert.equal(withoutPtc.includes("ds_code_eval"), false);
            assert.equal(withoutPtc.includes("tool_search"), true);
            assert.equal(withoutPtc.includes("tool_call"), true);

            const withPtc = bridge
                .listToolsForScope({ ...baseScope, enableProgrammaticToolCalling: true })
                .map((t) => t.name);
            assert.equal(withPtc.includes("ds_code_eval"), true);
            assert.equal(withPtc.includes("ds_task_inspect"), false);

            // Also works via session options override
            const withPtcOption = bridge
                .listToolsForScope(baseScope, { enableProgrammaticToolCalling: true })
                .map((t) => t.name);
            assert.equal(withPtcOption.includes("ds_code_eval"), true);

            // SystemPrompt & NativeDriver include PTC guidance only when enabled
            const sampleThread: ThreadRecord = {
                id: "t-ptc",
                sid: "s-ptc",
                projectId: "p-ptc",
                path: "/s-ptc/main",
                origin: "user",
                lifecycle: "alive",
                runState: "idle",
                driverInstanceId: "native-default",
                driverKind: "native",
                executionMode: "local-hybrid",
                target: { instance: "local", path: tempRoot },
                title: "PTC Thread",
                pendingApprovalCount: 0,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            };

            const directToolsWithPtc = bridge.listToolsForScope({
                ...baseScope,
                enableProgrammaticToolCalling: true,
            });
            const promptOff = await buildNativeSystemPrompt({
                thread: sampleThread,
                tools: directToolsWithPtc,
                discoverWorkspaceFiles: false,
                enableProgrammaticToolCalling: false,
            });
            assert.equal(promptOff.includes("Batch / Programmatic Tool Calling (PTC)"), false);

            const promptOn = await buildNativeSystemPrompt({
                thread: sampleThread,
                tools: directToolsWithPtc,
                discoverWorkspaceFiles: false,
                enableProgrammaticToolCalling: true,
            });
            assert.ok(promptOn.includes("Batch / Programmatic Tool Calling (PTC)"));
            assert.ok(promptOn.includes("ds_code_eval"));

            // Verify NativeDriver forwards enableProgrammaticToolCalling from turn context to system prompt
            let capturedSystemPrompt = "";
            const fakeChannel: ModelChannel = {
                async *stream(request): AsyncGenerator<ModelStreamChunk> {
                    const sysMsg = request.messages.find(
                        (m: CompiledMessage) => m.role === "system",
                    );
                    capturedSystemPrompt =
                        typeof sysMsg?.content === "string" ? sysMsg.content : "";
                    yield { type: "text_delta", delta: "Done." };
                    yield { type: "done" };
                },
            };
            const driver = new NativeDriver({ channelFactory: () => fakeChannel });
            const driverCfg: DriverInstanceConfig = {
                id: "native-default",
                name: "Native",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
                model: "native-mock",
            };
            await driver.runTurn(driverCfg, {
                thread: sampleThread,
                turnId: "turn-1",
                inputText: "Inspect files",
                mode: "followUp",
                history: [],
                toolExecutor: bridge.createDirectToolExecutor({
                    ...baseScope,
                    enableProgrammaticToolCalling: true,
                }),
                enableProgrammaticToolCalling: true,
                requestApproval: async () => "approve",
                emit: () => undefined,
                signal: new AbortController().signal,
            });
            assert.ok(capturedSystemPrompt.includes("Batch / Programmatic Tool Calling (PTC)"));

            store2.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("2. Non-mock default driver selection prefers available real driver over native-mock and falls back when none available", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave6-driver-"));
        try {
            const caps: DriverCapabilities = {
                streaming: true,
                thinking: false,
                resume: true,
                steer: false,
                followUp: true,
                fork: false,
                rollbackConversation: false,
                approvalInterception: false,
                mcpInjection: false,
                disableBuiltinTools: false,
                modelSelection: true,
            };

            let codexAvailable = true;
            const makeStubDriver = (
                kind: "claude" | "codex" | "acp",
                isAvailable: () => boolean,
            ): EngineDriver => ({
                kind,
                capabilities: caps,
                probe: async (): Promise<DriverHealthStatus> => ({
                    available: isAvailable(),
                    installed: isAvailable(),
                    status: isAvailable() ? "ready" : "error",
                    detail: isAvailable() ? `${kind} ready` : `${kind} unavailable`,
                }),
                runTurn: async (): Promise<DriverTurnResult> => ({
                    status: "completed",
                    assistantText: "ok",
                }),
            });

            const registry = new DriverRegistry();
            registry.register(new NativeDriver({ env: {} }));
            registry.register(makeStubDriver("codex", () => codexAvailable));
            registry.register(makeStubDriver("claude", () => false));
            registry.register(makeStubDriver("acp", () => false));

            const store = new EventStore({ dbPath: ":memory:", env: {} });
            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir: tempRoot,
                autoBackgroundRefresh: false,
            });

            // Probe all enabled drivers: native-default (mock) is ready AND codex-cli (real) is ready
            await orchestrator.providerStatus.probeAllEnabled();

            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "Driver Test",
                target: { instance: "local", path: tempRoot },
            })) as { projectId: string };

            // Without driverInstanceId, should pick codex-cli (real) instead of native-default (mock)!
            const t1 = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "Default Real Driver",
            })) as { threadId: string };
            assert.equal(store.getThread(t1.threadId)?.driverInstanceId, "codex-cli");

            // Now make codex unavailable and re-probe: only native-mock is available -> should fall back to native-default
            codexAvailable = false;
            await orchestrator.providerStatus.probeAllEnabled();

            const t2 = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                title: "Fallback Mock Driver",
            })) as { threadId: string };
            assert.equal(store.getThread(t2.threadId)?.driverInstanceId, "native-default");

            await orchestrator.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("3. Supports GET /api/threads/:id/diff?ignoreWhitespace=1 and POST /api/threads/:id/vcs/{stage,unstage,discard,commit} with path traversal rejection", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave6-vcs-"));
        const repoDir = join(tempRoot, "repo");
        const dataDir = join(tempRoot, "data");
        try {
            await runGit(tempRoot, ["init", repoDir]);
            await runGit(repoDir, ["config", "user.name", "Harness Test"]);
            await runGit(repoDir, ["config", "user.email", "harness@example.com"]);
            await runGit(repoDir, ["config", "core.hooksPath", "/dev/null"]);
            await writeFile(join(repoDir, "a.txt"), "hello world\nsecond line\n", "utf8");
            await writeFile(join(repoDir, "b.txt"), "beta\n", "utf8");
            await runGit(repoDir, ["add", "-A"]);
            await runGit(repoDir, ["commit", "-m", "chore(test): initial commit"]);

            const store = new EventStore({ dbPath: ":memory:", env: {} });
            const orchestrator = new HarnessOrchestrator({
                store,
                dataDir,
                autoBackgroundRefresh: false,
            });
            const server = new HarnessDaemonServer({
                orchestrator,
                dataDir,
                port: 0,
            });
            const started = await server.start();

            try {
                const proj = (await orchestrator.handleCommand({
                    type: "project.create",
                    name: "VCS Repo",
                    target: { instance: "local", path: repoDir },
                })) as { projectId: string };
                const created = (await orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: proj.projectId,
                    driverInstanceId: "native-default",
                    title: "VCS Thread",
                })) as { threadId: string };
                const threadId = created.threadId;

                // Whitespace-only edit to a.txt + semantic edit to b.txt
                await writeFile(join(repoDir, "a.txt"), "hello   world\nsecond line\n", "utf8");
                await writeFile(join(repoDir, "b.txt"), "beta updated\n", "utf8");

                // Default diff includes both a.txt and b.txt
                const diffNormalRes = await fetch(`${started.url}/api/threads/${threadId}/diff`);
                assert.equal(diffNormalRes.status, 200);
                const diffNormal = (await diffNormalRes.json()) as { files: DiffFileRecord[] };
                assert.ok(diffNormal.files.some((f) => f.path === "a.txt"));
                assert.ok(diffNormal.files.some((f) => f.path === "b.txt"));
                assert.equal(diffNormal.files.find((f) => f.path === "b.txt")?.staged, false);

                // ignoreWhitespace=1 omits whitespace-only a.txt while keeping b.txt
                const diffWsRes = await fetch(
                    `${started.url}/api/threads/${threadId}/diff?ignoreWhitespace=1`,
                );
                assert.equal(diffWsRes.status, 200);
                const diffWs = (await diffWsRes.json()) as { files: DiffFileRecord[] };
                assert.equal(
                    diffWs.files.some((f) => f.path === "a.txt"),
                    false,
                );
                assert.ok(diffWs.files.some((f) => f.path === "b.txt"));

                // Path traversal & invalid flag rejection on stage/unstage/discard
                for (const badPath of ["../escape.txt", "/etc/passwd", "-rf"]) {
                    const badStageRes = await fetch(
                        `${started.url}/api/threads/${threadId}/vcs/stage`,
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ paths: [badPath] }),
                        },
                    );
                    assert.equal(badStageRes.status, 400, `Expected 400 for stage ${badPath}`);

                    const badDiscardRes = await fetch(
                        `${started.url}/api/threads/${threadId}/vcs/discard`,
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ paths: [badPath] }),
                        },
                    );
                    assert.equal(badDiscardRes.status, 400, `Expected 400 for discard ${badPath}`);
                }

                // Stage only b.txt
                const stageRes = await fetch(`${started.url}/api/threads/${threadId}/vcs/stage`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ paths: ["b.txt"] }),
                });
                assert.equal(stageRes.status, 200);
                const stageJson = (await stageRes.json()) as VcsMutationResult;
                assert.equal(stageJson.ok, true);

                // Verify b.txt is marked staged=true in diff
                const diffAfterStage = (await (
                    await fetch(`${started.url}/api/threads/${threadId}/diff`)
                ).json()) as { files: DiffFileRecord[] };
                assert.equal(diffAfterStage.files.find((f) => f.path === "b.txt")?.staged, true);
                assert.equal(diffAfterStage.files.find((f) => f.path === "a.txt")?.staged, false);

                // Unstage b.txt
                const unstageRes = await fetch(
                    `${started.url}/api/threads/${threadId}/vcs/unstage`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ paths: ["b.txt"] }),
                    },
                );
                assert.equal(unstageRes.status, 200);
                const diffAfterUnstage = (await (
                    await fetch(`${started.url}/api/threads/${threadId}/diff`)
                ).json()) as { files: DiffFileRecord[] };
                assert.equal(diffAfterUnstage.files.find((f) => f.path === "b.txt")?.staged, false);

                // Create two untracked files; discard a.txt (tracked) and temp1.txt (untracked), keep temp2.txt
                await writeFile(join(repoDir, "temp1.txt"), "discard me\n", "utf8");
                await writeFile(join(repoDir, "temp2.txt"), "keep me\n", "utf8");

                const discardRes = await fetch(
                    `${started.url}/api/threads/${threadId}/vcs/discard`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ paths: ["a.txt", "temp1.txt"] }),
                    },
                );
                assert.equal(discardRes.status, 200);
                const discardJson = (await discardRes.json()) as VcsMutationResult;
                assert.equal(discardJson.ok, true);

                // a.txt restored, temp1.txt removed, temp2.txt untouched!
                assert.equal(
                    await readFile(join(repoDir, "a.txt"), "utf8"),
                    "hello world\nsecond line\n",
                );
                await assert.rejects(() => stat(join(repoDir, "temp1.txt")));
                assert.equal(await readFile(join(repoDir, "temp2.txt"), "utf8"), "keep me\n");

                // Commit with stageAll: true
                const commitRes = await fetch(`${started.url}/api/threads/${threadId}/vcs/commit`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        message: "feat(vcs): commit b and temp2",
                        stageAll: true,
                    }),
                });
                assert.equal(commitRes.status, 200);
                const commitJson = (await commitRes.json()) as VcsMutationResult;
                assert.equal(commitJson.ok, true);
                assert.ok(commitJson.commitHash && commitJson.commitHash.length >= 7);

                const headMsg = (await runGit(repoDir, ["log", "-1", "--pretty=%s"])).trim();
                assert.equal(headMsg, "feat(vcs): commit b and temp2");

                const finalDiff = (await (
                    await fetch(`${started.url}/api/threads/${threadId}/diff`)
                ).json()) as { files: DiffFileRecord[] };
                assert.equal(finalDiff.files.length, 0);
            } finally {
                await server.close();
                await orchestrator.close();
                store.close();
            }
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("4. Records WebhookChannelAdapter inbound & outbound recentDeliveries ring buffer (capped at 20) in BotStatusEntry", async () => {
        const store = new EventStore({ dbPath: ":memory:", env: {} });
        const effects = new EffectWorker();
        const dispatched: HarnessCommand[] = [];
        let outboundStatus = 200;

        const mockFetch = (async () => {
            return new Response(JSON.stringify({ ok: true }), {
                status: outboundStatus,
                headers: { "content-type": "application/json" },
            });
        }) as unknown as typeof fetch;

        try {
            // Confirm BUILTIN_BOT_ADAPTERS cleans up duplicate webhook fields and marks telegram implemented
            const webhookDesc = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "webhook");
            assert.equal(webhookDesc?.implemented, true);
            assert.deepEqual(webhookDesc?.configFields, []);

            const telegramDesc = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "telegram");
            assert.equal(telegramDesc?.implemented, true);
            assert.ok(telegramDesc?.configFields?.some((f) => f.key === "botTokenRef"));
            assert.ok(telegramDesc?.configFields?.some((f) => f.key === "apiBaseUrl"));
            assert.equal(
                telegramDesc?.configFields?.some((f) => f.key === "allowedChatIds"),
                false,
            );

            const adapter = new WebhookChannelAdapter({
                id: "wh-1",
                name: "Ring Buffer Hook",
                outboundUrl: "https://hooks.example.test/deliver",
                secret: "top-secret",
                defaultProjectId: "proj-1",
                eventSubscriptions: ["turn.completed"],
                fetch: mockFetch,
            });

            await adapter.start({
                store,
                dispatchCommand: async (cmd): Promise<JsonValue> => {
                    dispatched.push(cmd);
                    if (cmd.type === "thread.create") {
                        return { threadId: "t-wh-1" };
                    }
                    return { ok: true };
                },
            });

            // 1 failed inbound (bad secret)
            await assert.rejects(() =>
                adapter.handleWebhook({ message: "hi" }, { "x-webhook-secret": "wrong" }),
            );

            // 12 successful inbounds
            for (let i = 0; i < 12; i += 1) {
                await adapter.handleWebhook(
                    { threadId: "t-wh-1", message: `msg-${i}` },
                    { "x-webhook-secret": "top-secret" },
                );
            }

            // 10 outbounds (9 ok, 1 HTTP 500) -> total 23 deliveries, ring buffer must cap at 20
            for (let i = 0; i < 10; i += 1) {
                outboundStatus = i === 9 ? 500 : 200;
                const env: StoredEventEnvelope = {
                    eventLogId: "log-1",
                    seq: i + 1,
                    timestamp: new Date().toISOString(),
                    event: {
                        type: "turn.completed",
                        turn: {
                            id: `turn-${i}`,
                            threadId: "t-wh-1",
                            state: "completed",
                            inputText: "hi",
                            mode: "followUp",
                            startedAt: new Date().toISOString(),
                        },
                    },
                };
                await adapter.onEvent(env);
            }

            const metrics = adapter.getMetrics();
            assert.equal(metrics.messagesIn, 12);
            assert.equal(metrics.messagesOut, 9);
            assert.ok(metrics.recentDeliveries);
            assert.equal(metrics.recentDeliveries.length, 20);
            const lastDelivery = metrics.recentDeliveries[metrics.recentDeliveries.length - 1];
            assert.equal(lastDelivery?.direction, "out");
            assert.equal(lastDelivery?.ok, false);
            assert.equal(lastDelivery?.statusCode, 500);

            // Also verify ChannelManager surfaces recentDeliveries on BotStatusEntry
            const manager = new ChannelManager(
                store,
                effects,
                async (cmd): Promise<JsonValue> => {
                    if (cmd.type === "thread.create") return { threadId: "t-cm-1" };
                    return { ok: true };
                },
                { fetch: mockFetch, disableTelegramPolling: true },
            );
            const nowIso = new Date().toISOString();
            const botCfg = store.upsertBotConfig({
                id: "bot-persisted-hook",
                name: "Persisted Hook",
                kind: "webhook",
                enabled: true,
                outboundUrl: "https://hooks.example.test/deliver",
                secretRef: "cm-secret",
                eventSubscriptions: ["turn.completed"],
                createdAt: nowIso,
                updatedAt: nowIso,
            });
            await manager.start();
            await manager.handleInboundWebhook(
                botCfg.id,
                { threadId: "t-cm-1", message: "hello" },
                { "x-webhook-secret": "cm-secret" },
            );
            const statusEntry: BotStatusEntry | undefined = manager
                .listBotStatuses()
                .find((b) => b.config.id === botCfg.id);
            assert.ok(statusEntry?.recentDeliveries && statusEntry.recentDeliveries.length === 1);
            assert.equal(statusEntry.recentDeliveries[0]?.direction, "in");
            assert.equal(statusEntry.recentDeliveries[0]?.ok, true);

            await manager.stop();
        } finally {
            await effects.close();
            store.close();
        }
    });

    it("5. Runs TelegramChannelAdapter with mocked fetch: getMe test, allowedChatIds, thread mapping, inline_keyboard approvals, and callback_query resolution", async () => {
        const store = new EventStore({ dbPath: ":memory:", env: {} });
        const dispatched: HarnessCommand[] = [];
        const fetchCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> =
            [];

        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            const method = init?.method ?? "GET";
            const body =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : undefined;
            fetchCalls.push({ url, method, ...(body !== undefined ? { body } : {}) });

            if (url.endsWith("/getMe")) {
                return new Response(
                    JSON.stringify({
                        ok: true,
                        result: { id: 999, is_bot: true, username: "harness_test_bot" },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            }
            return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as unknown as typeof fetch;

        try {
            // Unconfigured telegram adapter (missing env token) starts cleanly as unconfigured
            const unconfigured = new TelegramChannelAdapter({
                id: "tg-unconf",
                name: "Unconfigured TG",
                botTokenRef: "MISSING_TG_ENV_VAR",
                env: {},
                fetchImpl: mockFetch,
                disablePolling: true,
            });
            await unconfigured.start({
                store,
                dispatchCommand: async () => ({ ok: true }),
            });
            assert.equal(unconfigured.getRuntimeStatus(), "unconfigured");
            assert.equal(unconfigured.getStatus().connected, false);
            const unconfTest = await unconfigured.test();
            assert.equal(unconfTest.ok, false);
            assert.equal(unconfTest.status, "unconfigured");

            // Configured telegram adapter with env var token + allowedChatIds
            const rawToken = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
            const tg = new TelegramChannelAdapter({
                id: "tg-1",
                name: "Ops TG",
                botTokenRef: "MY_TG_TOKEN",
                apiBaseUrl: "https://tg-mock.local",
                allowedChatIds: ["1001"],
                defaultProjectId: "proj-tg",
                defaultApprovalProfile: "supervised",
                defaultExecutionMode: "local-hybrid",
                eventSubscriptions: ["turn.completed", "approval.requested"],
                env: { MY_TG_TOKEN: rawToken },
                fetchImpl: mockFetch,
                disablePolling: true,
            });

            // Seed project & thread lookup behavior
            let threadCounter = 0;
            const createdThreads = new Map<string, ThreadRecord>();
            const fakeHost = {
                store: {
                    ...store,
                    getThread: (id: string) => createdThreads.get(id),
                    listProjects: () => [{ id: "proj-tg" }],
                    listItems: () => [],
                } as unknown as EventStore,
                dispatchCommand: async (cmd: HarnessCommand): Promise<JsonValue> => {
                    dispatched.push(cmd);
                    if (cmd.type === "thread.create") {
                        threadCounter += 1;
                        const tid = `tg-thread-${threadCounter}`;
                        createdThreads.set(tid, {
                            id: tid,
                            sid: `sid-${threadCounter}`,
                            projectId: cmd.projectId,
                            path: `/sid-${threadCounter}/main`,
                            origin: "bot",
                            lifecycle: "alive",
                            runState: "running",
                            driverInstanceId: "native-default",
                            driverKind: "native",
                            executionMode: "local-hybrid",
                            target: { instance: "local", path: "/tmp" },
                            title: cmd.title ?? "TG",
                            pendingApprovalCount: 0,
                            createdAt: new Date().toISOString(),
                            updatedAt: new Date().toISOString(),
                        });
                        return { threadId: tid };
                    }
                    return { ok: true };
                },
            };

            await tg.start(fakeHost);
            assert.equal(tg.getRuntimeStatus(), "running");
            assert.equal(tg.getStatus().connected, true);

            // test() calls getMe and returns @username
            const testRes = await tg.test();
            assert.equal(testRes.ok, true);
            assert.equal(testRes.detail, "@harness_test_bot");
            assert.ok(
                fetchCalls.some((c) => c.url === `https://tg-mock.local/bot${rawToken}/getMe`),
            );

            // Unauthorized chat ID is rejected & recorded in recentDeliveries
            await tg.handleTelegramUpdate({
                update_id: 1,
                message: { chat: { id: 9999 }, text: "intruder" },
            });
            assert.equal(dispatched.length, 0);
            assert.ok(
                tg
                    .getMetrics()
                    .recentDeliveries?.some(
                        (d) => d.direction === "in" && !d.ok && d.summary.includes("9999"),
                    ),
            );

            // Authorized chat ID creates thread on first message and reuses it on second
            await tg.handleTelegramUpdate({
                update_id: 2,
                message: { chat: { id: 1001 }, text: "First prompt" },
            });
            assert.equal(dispatched[0]?.type, "thread.create");
            assert.equal(dispatched[1]?.type, "thread.send");
            const firstThreadId = tg.getMappedThreadId("1001");
            assert.equal(firstThreadId, "tg-thread-1");

            await tg.handleTelegramUpdate({
                update_id: 3,
                message: { chat: { id: 1001 }, text: "Follow-up prompt" },
            });
            assert.equal(dispatched.length, 3);
            assert.equal(dispatched[2]?.type, "thread.send");
            assert.equal(
                (dispatched[2] as Extract<HarnessCommand, { type: "thread.send" }>).threadId,
                "tg-thread-1",
            );

            // /status replies with active thread id & runState
            await tg.handleTelegramUpdate({
                update_id: 4,
                message: { chat: { id: 1001 }, text: "/status" },
            });
            const statusSendCall = fetchCalls[fetchCalls.length - 1];
            assert.ok(statusSendCall?.url.endsWith("/sendMessage"));
            assert.ok(String(statusSendCall?.body?.text ?? "").includes("tg-thread-1"));

            // Outbound approval.requested sends inline_keyboard buttons to mapped chat
            await tg.onEvent({
                eventLogId: "log-tg",
                seq: 10,
                timestamp: new Date().toISOString(),
                event: {
                    type: "approval.requested",
                    approval: {
                        id: "appr-42",
                        threadId: "tg-thread-1",
                        threadPath: "/sid-1/main",
                        source: "bridge",
                        toolName: "ds_bash_run",
                        summary: "Run pnpm test",
                        status: "pending",
                        createdAt: new Date().toISOString(),
                    },
                },
            });
            const approvalMsgCall = fetchCalls[fetchCalls.length - 1];
            assert.ok(approvalMsgCall?.url.endsWith("/sendMessage"));
            assert.equal(approvalMsgCall?.body?.chat_id, "1001");
            const keyboard = (
                approvalMsgCall?.body?.reply_markup as {
                    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
                }
            )?.inline_keyboard;
            assert.ok(Array.isArray(keyboard) && keyboard[0]?.length === 3);
            assert.equal(keyboard[0]?.[0]?.callback_data, "approve:appr-42");
            assert.equal(keyboard[0]?.[1]?.callback_data, "approve_session:appr-42");
            assert.equal(keyboard[0]?.[2]?.callback_data, "deny:appr-42");

            // callback_query resolves approval and calls answerCallbackQuery
            await tg.handleTelegramUpdate({
                update_id: 5,
                callback_query: {
                    id: "cbq-1",
                    message: { chat: { id: 1001 } },
                    data: "approve_session:appr-42",
                },
            });
            const lastCmd = dispatched[dispatched.length - 1];
            assert.deepEqual(lastCmd, {
                type: "approval.resolve",
                approvalId: "appr-42",
                decision: "approve_session",
            });
            const answerCall = fetchCalls[fetchCalls.length - 1];
            assert.ok(answerCall?.url.endsWith("/answerCallbackQuery"));
            assert.equal(answerCall?.body?.callback_query_id, "cbq-1");

            // /new resets chat->thread mapping
            await tg.handleTelegramUpdate({
                update_id: 6,
                message: { chat: { id: 1001 }, text: "/new" },
            });
            assert.equal(tg.getMappedThreadId("1001"), undefined);
            const newReplyCall = fetchCalls[fetchCalls.length - 1];
            assert.equal(newReplyCall?.body?.text, "Started a fresh session for this chat.");

            await tg.stop();
            assert.equal(tg.getStatus().connected, false);
        } finally {
            store.close();
        }
    });
});
