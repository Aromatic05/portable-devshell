import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
    BridgeToolSurface,
    type ControlBridgeSession,
} from "@portable-devshell/harness-bridge-devshell";
import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    DriverCapabilities,
    DriverInstanceConfig,
    WsServerMessage,
} from "@portable-devshell/harness-contracts";
import {
    DriverCapabilityError,
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import {
    MockModelChannel,
    NativeDriver,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import { WebhookChannelAdapter } from "../src/ChannelManager.js";
import { parseDaemonCliArgs } from "../src/Cli.js";
import { seedDemoWorkspace } from "../src/DemoSeed.js";
import { EventStore } from "../src/EventStore.js";
import { HarnessOrchestrator } from "../src/Orchestrator.js";
import {
    getRuntimeStatePath,
    readRuntimeState,
    removeRuntimeState,
    writeRuntimeState,
} from "../src/RuntimeState.js";
import { HarnessDaemonServer } from "../src/Server.js";
import { VcsService } from "../src/VcsService.js";

const execFileAsync = promisify(execFile);

class ScriptedModelChannel implements ModelChannel {
    readonly #turns: readonly (readonly ModelStreamChunk[])[];
    #index = 0;

    constructor(turns: readonly (readonly ModelStreamChunk[])[]) {
        this.#turns = turns;
    }

    async *stream(_request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const script = this.#turns[Math.min(this.#index, this.#turns.length - 1)] ?? [
            { type: "text_delta", delta: "Done." },
            { type: "done" },
        ];
        this.#index += 1;
        for (const chunk of script) {
            yield chunk;
        }
    }
}

class FakeExternalDriver implements EngineDriver {
    readonly kind;
    readonly capabilities: DriverCapabilities;
    readonly receivedInputs: string[] = [];

    constructor(kind: "claude" | "codex", rollbackConversation = false) {
        this.kind = kind;
        this.capabilities = {
            streaming: true,
            thinking: false,
            resume: true,
            steer: false,
            followUp: true,
            fork: false,
            rollbackConversation,
            approvalInterception: true,
            mcpInjection: true,
            disableBuiltinTools: true,
            modelSelection: true,
        };
    }

    async probe(): Promise<DriverHealthStatus> {
        return { available: true, detail: `Fake ${this.kind} ready` };
    }

    async runTurn(
        _instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        this.receivedInputs.push(context.inputText);
        context.emit({
            type: "assistant_delta",
            itemId: `${context.turnId}:assistant`,
            delta: `[${this.kind}] Reviewed: ${context.inputText}`,
        });
        return {
            status: "completed",
            assistantText: `[${this.kind}] Reviewed: ${context.inputText}`,
        };
    }
}

async function waitForCondition(
    predicate: () => boolean,
    timeoutMs = 5_000,
    intervalMs = 20,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition was not met within ${timeoutMs}ms.`);
}

async function postMcpRpc(
    url: string,
    token: string,
    method: string,
    params?: Record<string, unknown>,
    id = 1,
): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
        }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
}

describe("@portable-devshell/harness-daemon", () => {
    it("persists SQLite WAL events, validates (seq, eventLogId) replay cursors, and recovers interrupted runs on restart", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-daemon-store-"));
        const dbPath = join(tempDir, "harness.db");

        try {
            const store1 = new EventStore({ dbPath, env: {} });
            const logId1 = store1.eventLogId;
            assert.ok(logId1.length > 0);

            // Default drivers seeded automatically
            const drivers = store1.listDriverConfigs();
            assert.ok(drivers.some((d) => d.id === "native-default" && d.apiProtocol === "mock"));
            assert.ok(drivers.some((d) => d.id === "claude-cli"));
            assert.ok(drivers.some((d) => d.id === "codex-cli"));
            assert.ok(drivers.some((d) => d.id === "acp-generic" && !d.enabled));

            const now = new Date().toISOString();
            store1.appendEvent({
                type: "project.upserted",
                project: {
                    id: "proj-1",
                    name: "Alpha",
                    target: { instance: "local", path: tempDir },
                    createdAt: now,
                    updatedAt: now,
                },
            });
            store1.appendEvent({
                type: "session.created",
                session: {
                    sid: "a7k2m9",
                    projectId: "proj-1",
                    title: "Session 1",
                    createdAt: now,
                    updatedAt: now,
                },
            });
            store1.appendEvent({
                type: "thread.created",
                thread: {
                    id: "thread-1",
                    sid: "a7k2m9",
                    projectId: "proj-1",
                    path: "/a7k2m9/main",
                    origin: "user",
                    lifecycle: "alive",
                    runState: "idle",
                    driverInstanceId: "native-default",
                    driverKind: "native",
                    executionMode: "local-hybrid",
                    target: { instance: "local", path: tempDir },
                    title: "Main",
                    pendingApprovalCount: 0,
                    createdAt: now,
                    updatedAt: now,
                },
            });

            const seqBeforeTurn = store1.latestSeq;
            store1.appendEvent({
                type: "turn.started",
                turn: {
                    id: "turn-orphan",
                    threadId: "thread-1",
                    state: "running",
                    inputText: "in-flight before crash",
                    mode: "followUp",
                    startedAt: now,
                },
            });
            store1.appendEvent({
                type: "approval.requested",
                approval: {
                    id: "appr-orphan",
                    threadId: "thread-1",
                    threadPath: "/a7k2m9/main",
                    turnId: "turn-orphan",
                    source: "bridge",
                    toolName: "ds_bash_run",
                    summary: "Run ls",
                    status: "pending",
                    createdAt: now,
                },
            });

            // Replay cursor checks
            const validReplay = store1.listEventsAfter(logId1, seqBeforeTurn);
            assert.equal(validReplay.valid, true);
            assert.equal(validReplay.events.length, 2);

            const badLogReplay = store1.listEventsAfter("wrong-log-id", 0);
            assert.equal(badLogReplay.valid, false);

            // Pruning invalidates cursors behind the replay window
            store1.pruneOldEvents(1);
            const behindWindow = store1.listEventsAfter(logId1, 1);
            assert.equal(behindWindow.valid, false);

            store1.close();

            // Reopen DB (simulates daemon restart)
            const store2 = new EventStore({ dbPath, env: {} });
            assert.equal(store2.eventLogId, logId1);
            assert.equal(store2.resolveActiveThreadByPath("/a7k2m9/main")?.id, "thread-1");

            const recovered = store2.recoverInterruptedRuns();
            assert.equal(recovered.recoveredTurns, 1);
            assert.equal(recovered.recoveredThreads, 1);

            assert.equal(store2.getTurn("turn-orphan")?.state, "interrupted");
            assert.equal(store2.getThread("thread-1")?.runState, "interrupted");
            assert.equal(store2.getApproval("appr-orphan")?.status, "expired");
            assert.equal(store2.listPendingApprovals().length, 0);

            store2.close();
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("supports FTS5 memory search and cross-scope filtering", () => {
        const store = new EventStore({ env: {} });
        const now = new Date().toISOString();

        store.appendEvent({
            type: "memory.upserted",
            memory: {
                id: "m1",
                scope: "global",
                key: "sqlite-rule",
                title: "SQLite Builtin Policy",
                content: "Always use Node 24 built-in DatabaseSync with WAL journaling.",
                tags: ["sqlite", "policy"],
                createdAt: now,
                updatedAt: now,
            },
        });
        store.appendEvent({
            type: "memory.upserted",
            memory: {
                id: "m2",
                scope: "project",
                projectId: "proj-a",
                key: "deploy-target",
                title: "Project A Deploy",
                content: "Deploy using container image registry with WAL backups.",
                tags: ["deploy"],
                createdAt: now,
                updatedAt: now,
            },
        });
        store.appendEvent({
            type: "memory.upserted",
            memory: {
                id: "m3",
                scope: "thread",
                threadId: "thread-x",
                key: "scratch-note",
                title: "Thread Scratchpad",
                content: "Remember to verify WAL recovery before merging.",
                tags: ["todo"],
                createdAt: now,
                updatedAt: now,
            },
        });

        const allWal = store.searchMemories({ query: "WAL" });
        assert.equal(allWal.length, 3);

        const projectOnly = store.searchMemories({
            scope: "project",
            projectId: "proj-a",
            query: "registry",
        });
        assert.equal(projectOnly.length, 1);
        assert.equal(projectOnly[0].id, "m2");

        const wrongProject = store.searchMemories({
            scope: "project",
            projectId: "proj-b",
            query: "registry",
        });
        assert.equal(wrongProject.length, 0);

        const threadOnly = store.searchMemories({
            scope: "thread",
            threadId: "thread-x",
            query: "recovery",
        });
        assert.equal(threadOnly.length, 1);
        assert.equal(threadOnly[0].id, "m3");

        store.close();
    });

    it("runs NativeDriver streaming turns and enforces unified ApprovalQueue approve/deny + session cache", async () => {
        const store = new EventStore({ env: {} });
        store.updateGlobalSettings({ toolDiscoveryMode: "eager" });
        const channel = new ScriptedModelChannel([
            // Step 1: call memory_upsert (requires approval)
            [
                { type: "thinking_delta", delta: "Saving preference to memory..." },
                {
                    type: "tool_call",
                    id: "call-1",
                    name: "memory_upsert",
                    arguments: {
                        scope: "project",
                        key: "style-guide",
                        title: "Style Guide",
                        content: "Use 4 spaces.",
                    },
                },
                { type: "done" },
            ],
            // Step 2: finish turn
            [
                { type: "text_delta", delta: "Saved " },
                { type: "text_delta", delta: "successfully." },
                { type: "usage", inputTokens: 120, outputTokens: 25 },
                { type: "done" },
            ],
            // Turn 2: call memory_upsert again (auto-approved via approve_session!)
            [
                {
                    type: "tool_call",
                    id: "call-2",
                    name: "memory_upsert",
                    arguments: {
                        scope: "project",
                        key: "style-guide-2",
                        title: "Style Guide 2",
                        content: "Use double quotes.",
                    },
                },
                { type: "done" },
            ],
            [{ type: "text_delta", delta: "Second save done." }, { type: "done" }],
            // Turn 3: call board_post (will be denied!)
            [
                {
                    type: "tool_call",
                    id: "call-3",
                    name: "board_post",
                    arguments: {
                        title: "Denied Post",
                        content: "Should not be written",
                    },
                },
                { type: "done" },
            ],
            [{ type: "text_delta", delta: "Understood, skipped posting." }, { type: "done" }],
        ]);

        const registry = new DriverRegistry();
        registry.register(
            new NativeDriver({
                channelFactory: () => channel,
                requireApprovalForTools: ["memory_upsert", "board_post"],
            }),
        );

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "TestProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            const { threadId } = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "Save style guide",
            });

            // Wait for approval request to become pending
            await waitForCondition(() => store.listPendingApprovals(threadId).length === 1);
            const pending = store.listPendingApprovals(threadId)[0];
            assert.equal(pending.toolName, "memory_upsert");
            assert.equal(store.getThread(threadId)?.runState, "waiting_approval");

            // Resolve with approve_session
            await orchestrator.handleCommand({
                type: "approval.resolve",
                approvalId: pending.id,
                decision: "approve_session",
            });

            await orchestrator.effects.drain("driver", threadId);

            assert.equal(store.getThread(threadId)?.runState, "completed");
            const items = store.listItems(threadId);
            const assistant = items.find((i) => i.kind === "assistant_message");
            assert.equal(assistant?.kind, "assistant_message");
            assert.equal(assistant.text, "Saved successfully.");

            // Memory was persisted by the in-process bridge tool executor
            const savedMem = store.searchMemories({ projectId, query: "spaces" });
            assert.equal(savedMem.length, 1);

            // Second turn calling memory_upsert should succeed WITHOUT needing another approval!
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "Save second style guide",
            });
            await orchestrator.effects.drain("driver", threadId);
            assert.equal(store.listPendingApprovals(threadId).length, 0);
            assert.equal(store.searchMemories({ projectId, query: "double quotes" }).length, 1);

            // Third turn calling board_post -> deny approval and verify tool call failed without posting
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "Post to board",
            });
            await waitForCondition(() => store.listPendingApprovals(threadId).length === 1);
            const denyPending = store.listPendingApprovals(threadId)[0];
            assert.equal(denyPending.toolName, "board_post");

            await orchestrator.handleCommand({
                type: "approval.resolve",
                approvalId: denyPending.id,
                decision: "deny",
                reason: "Not ready to broadcast",
            });
            await orchestrator.effects.drain("driver", threadId);

            assert.equal(store.getApproval(denyPending.id)?.status, "denied");
            const deniedTool = store
                .listItems(threadId)
                .find((i) => i.kind === "tool_call" && i.callId === "call-3");
            assert.equal(deniedTool?.kind, "tool_call");
            assert.equal(deniedTool.status, "failed");
            assert.ok(deniedTool.error?.includes("denied"));
        } finally {
            await orchestrator.close();
            store.close();
        }
    });

    it("enforces Scoped MCP Bridge over HTTP: tools/list, memory tools, heterogeneous agent_spawn, cross-session ACL Unknown Agent, and Reactive Wakeup", async () => {
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        const fakeCodex = new FakeExternalDriver("codex", false);
        const parentMessages: string[] = [];

        registry.register(
            new NativeDriver({
                channelFactory: () => ({
                    async *stream(req) {
                        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
                        if (lastUser) parentMessages.push(lastUser.content);
                        yield { type: "text_delta", delta: "Parent acknowledged wakeup." };
                        yield { type: "done" };
                    },
                }),
            }),
        );
        registry.register(fakeCodex);

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        const server = new HarnessDaemonServer({ orchestrator, port: 0 });
        const started = await server.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "CollabProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            // Create two separate sessions (Session A & Session B)
            const threadA = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                sid: "aaaa1111",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const threadB = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                sid: "bbbb2222",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            assert.equal(threadA.path, "/aaaa1111/main");
            assert.equal(threadB.path, "/bbbb2222/main");

            // Issue scoped bridge token for Session A main thread
            const issued = orchestrator.bridge.issueScope({
                threadId: threadA.threadId,
                sid: threadA.sid,
                selfPath: threadA.path,
                projectId,
                executionMode: "local-hybrid",
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
            });

            // 1. initialize
            const initRes = await postMcpRpc(started.mcpBridgeUrl, issued.token, "initialize");
            assert.equal(initRes.status, 200);
            assert.ok(initRes.body.result);

            // 2. Progressive tools/list BEFORE spawning children: agent_spawn present, agent_poll NOT yet expanded
            const listBefore = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/list");
            const toolsBefore = (
                listBefore.body.result as { tools: Array<{ name: string }> }
            ).tools.map((t) => t.name);
            assert.ok(toolsBefore.includes("memory_upsert"));
            assert.ok(toolsBefore.includes("memory_search"));
            assert.ok(toolsBefore.includes("agent_spawn"));
            assert.ok(!toolsBefore.includes("agent_poll"));

            // 3. memory_upsert + memory_search over HTTP MCP
            const upsertRes = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/call", {
                name: "memory_upsert",
                arguments: {
                    scope: "project",
                    key: "acl-spec",
                    title: "ACL Spec",
                    content: "Cross session access must return Unknown Agent.",
                },
            });
            assert.equal((upsertRes.body.result as { isError: boolean }).isError, false);

            const searchRes = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/call", {
                name: "memory_search",
                arguments: { query: "Unknown Agent" },
            });
            const searchText = (searchRes.body.result as { content: Array<{ text: string }> })
                .content[0].text;
            assert.ok(searchText.includes("acl-spec"));

            // 4. Spawn heterogeneous child `/aaaa1111/main/codex-review`
            const spawnRes = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/call", {
                name: "agent_spawn",
                arguments: {
                    name: "codex-review",
                    task: "Audit cross-session ACL",
                    driver: "codex",
                },
            });
            const spawnResult = spawnRes.body.result as {
                isError: boolean;
                content: Array<{ text: string }>;
            };
            assert.equal(spawnResult.isError, false);
            const spawned = JSON.parse(spawnResult.content[0].text) as {
                agent: string;
                driver: string;
                threadId: string;
            };
            assert.equal(spawned.agent, "/aaaa1111/main/codex-review");
            assert.equal(spawned.driver, "codex");

            // 5. Progressive tools/list AFTER spawning child: agent_poll/interact/manage now expanded!
            const listAfter = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/list");
            const toolsAfter = (
                listAfter.body.result as { tools: Array<{ name: string }> }
            ).tools.map((t) => t.name);
            assert.ok(toolsAfter.includes("agent_poll"));
            assert.ok(toolsAfter.includes("agent_interact"));
            assert.ok(toolsAfter.includes("agent_manage"));

            // 6. Cross-session ACL check: accessing `/bbbb2222/main` MUST return "Unknown Agent" (zero leak!)
            const crossRes = await postMcpRpc(started.mcpBridgeUrl, issued.token, "tools/call", {
                name: "agent_interact",
                arguments: {
                    agent: "/bbbb2222/main",
                    message: "Trying to peek at another session",
                },
            });
            const crossPayload = crossRes.body.result as {
                isError: boolean;
                content: Array<{ text: string }>;
            };
            assert.equal(crossPayload.isError, true);
            assert.equal(crossPayload.content[0].text, "Unknown Agent");

            // 7. Wait for codex-review turn + Reactive Wakeup back to parent!
            await orchestrator.effects.drain();
            assert.equal(fakeCodex.receivedInputs.length, 1);
            assert.ok(
                parentMessages.some((msg) =>
                    msg.includes("[Reactive Wakeup from /aaaa1111/main/codex-review (completed)]"),
                ),
            );
            const parentItems = store.listItems(threadA.threadId);
            assert.ok(
                parentItems.some(
                    (i) =>
                        i.kind === "agent_event" &&
                        i.targetPath === "/aaaa1111/main/codex-review" &&
                        i.eventKind === "completed",
                ),
            );
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
        }
    });

    it("streams live event_delta over real WebSocket, enforces gatewayToken, and serves static WebUI", async () => {
        const tempWebDir = await mkdtemp(join(tmpdir(), "harness-daemon-web-"));
        await writeFile(join(tempWebDir, "index.html"), "<html><body>Harness UI</body></html>");

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(
            new NativeDriver({
                channelFactory: () => new MockModelChannel(),
            }),
        );

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        const gatewayToken = "test-secret-token-123";
        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken,
            webDistDir: tempWebDir,
        });
        const started = await server.start();

        try {
            // Static SPA hosting works at both `/` and `/web/extensions/harness`
            const spaRoot = await fetch(`${started.url}/`);
            assert.equal(spaRoot.status, 200);
            assert.ok((await spaRoot.text()).includes("Harness UI"));

            const spaPrefixed = await fetch(`${started.url}/web/extensions/harness/threads/demo`);
            assert.equal(spaPrefixed.status, 200);
            assert.ok((await spaPrefixed.text()).includes("Harness UI"));

            // Unauthenticated /api/shell rejected with 401
            const unauthApi = await fetch(`${started.url}/api/shell`);
            assert.equal(unauthApi.status, 401);

            // Unauthenticated WebSocket closed with 4401
            const unauthCloseCode = await new Promise<number>((resolveCode) => {
                const badWs = new WebSocket(started.wsUrl);
                badWs.once("close", (code) => resolveCode(code));
            });
            assert.equal(unauthCloseCode, 4401);

            // Authenticated WebSocket flow: hello -> hello_ok -> subscribe_shell -> thread.send -> event_delta
            const ws = new WebSocket(`${started.wsUrl}?token=${gatewayToken}`);
            const received: WsServerMessage[] = [];
            ws.on("message", (data) => {
                received.push(JSON.parse(data.toString("utf8")) as WsServerMessage);
            });

            await new Promise<void>((resolveOpen, rejectOpen) => {
                ws.once("open", () => resolveOpen());
                ws.once("error", rejectOpen);
            });

            ws.send(JSON.stringify({ type: "hello", protocolVersion: "1.0.0", clientKind: "cli" }));
            await waitForCondition(() => received.some((m) => m.type === "hello_ok"));

            ws.send(JSON.stringify({ type: "subscribe_shell" }));
            await waitForCondition(() => received.some((m) => m.type === "shell_snapshot"));

            ws.send(
                JSON.stringify({
                    type: "command",
                    requestId: "req-proj",
                    command: {
                        type: "project.create",
                        name: "WsProj",
                        target: { instance: "local", path: tmpdir() },
                    },
                }),
            );
            await waitForCondition(() =>
                received.some((m) => m.type === "command_ack" && m.requestId === "req-proj"),
            );
            const projAck = received.find(
                (m) => m.type === "command_ack" && m.requestId === "req-proj",
            ) as Extract<WsServerMessage, { type: "command_ack" }>;
            const projectId = (projAck.result as { projectId: string }).projectId;

            ws.send(
                JSON.stringify({
                    type: "command",
                    requestId: "req-thread",
                    command: {
                        type: "thread.create",
                        projectId,
                        driverInstanceId: "native-default",
                    },
                }),
            );
            await waitForCondition(() =>
                received.some((m) => m.type === "command_ack" && m.requestId === "req-thread"),
            );
            const threadAck = received.find(
                (m) => m.type === "command_ack" && m.requestId === "req-thread",
            ) as Extract<WsServerMessage, { type: "command_ack" }>;
            const threadId = (threadAck.result as { threadId: string }).threadId;

            ws.send(JSON.stringify({ type: "subscribe_thread", threadId }));
            await waitForCondition(() => received.some((m) => m.type === "thread_snapshot"));

            ws.send(
                JSON.stringify({
                    type: "command",
                    requestId: "req-send",
                    command: {
                        type: "thread.send",
                        threadId,
                        message: "Hello over WebSocket!",
                    },
                }),
            );

            await waitForCondition(() =>
                received.some(
                    (m) =>
                        m.type === "event_delta" &&
                        m.events.some((e) => e.event.type === "turn.completed"),
                ),
            );

            const hasAssistantItem = received.some(
                (m) =>
                    m.type === "event_delta" &&
                    m.events.some(
                        (e) =>
                            e.event.type === "item.appended" &&
                            e.event.item.kind === "assistant_message",
                    ),
            );
            assert.equal(hasAssistantItem, true);

            ws.close();
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempWebDir, { recursive: true, force: true });
        }
    });

    it("honestly rejects rollback when driver.capabilities.rollbackConversation is false, and restores hidden git checkpoint when true", async () => {
        const repoDir = await mkdtemp(join(tmpdir(), "harness-daemon-git-"));
        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
        };

        await execFileAsync("git", ["init"], { cwd: repoDir, env: gitEnv });
        await writeFile(join(repoDir, "app.txt"), "version-1\n");
        await execFileAsync("git", ["add", "app.txt"], { cwd: repoDir, env: gitEnv });
        await execFileAsync("git", ["commit", "--no-verify", "-m", "chore(test): init"], {
            cwd: repoDir,
            env: gitEnv,
        });

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(
            new NativeDriver({
                channelFactory: () => new MockModelChannel(),
            }),
        );
        registry.register(new FakeExternalDriver("claude", false));

        const vcs = new VcsService();
        const orchestrator = new HarnessOrchestrator({ store, registry, vcs });
        await orchestrator.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "GitProj",
                target: { instance: "local", path: repoDir },
            })) as { projectId: string };

            // 1. Claude thread (rollbackConversation === false) MUST reject rollback before touching VCS
            const claudeThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "claude-cli",
            })) as { threadId: string };

            const claudeSend = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId: claudeThread.threadId,
                message: "Edit something",
            })) as { turnId: string };
            await orchestrator.effects.drain();

            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "thread.rollback",
                        threadId: claudeThread.threadId,
                        turnId: claudeSend.turnId,
                    }),
                (error: unknown) =>
                    error instanceof DriverCapabilityError &&
                    error.missingCapabilities.includes("rollbackConversation"),
            );

            // 2. Native thread (rollbackConversation === true) captures hidden ref checkpoint and restores it cleanly
            const nativeThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            await writeFile(join(repoDir, "app.txt"), "version-2-checkpointed\n");
            const turn1 = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId: nativeThread.threadId,
                message: "Turn 1",
            })) as { turnId: string };
            await orchestrator.effects.drain();

            const savedTurn1 = store.getTurn(turn1.turnId);
            assert.ok(savedTurn1?.checkpointRef?.startsWith("refs/harness/checkpoints/"));

            // Real git branch commit history must remain untouched (still only 1 commit!)
            const logOut = await execFileAsync("git", ["rev-list", "--count", "HEAD"], {
                cwd: repoDir,
            });
            assert.equal(logOut.stdout.trim(), "1");

            // Mutate working tree in Turn 2
            await writeFile(join(repoDir, "app.txt"), "version-3-bad\n");
            await writeFile(join(repoDir, "unwanted.txt"), "remove me\n");
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: nativeThread.threadId,
                message: "Turn 2",
            });
            await orchestrator.effects.drain();

            // Roll back to Turn 1
            const rollbackRes = (await orchestrator.handleCommand({
                type: "thread.rollback",
                threadId: nativeThread.threadId,
                turnId: turn1.turnId,
            })) as { vcsRestored: boolean };
            assert.equal(rollbackRes.vcsRestored, true);

            const restoredContent = await readFile(join(repoDir, "app.txt"), "utf8");
            assert.equal(restoredContent, "version-2-checkpointed\n");
            assert.equal(store.listTurns(nativeThread.threadId).length, 1);

            // Opt-in DemoSeed sanity check
            const seed = await seedDemoWorkspace(orchestrator, store);
            assert.equal(seed.sid, "dm7k2m9p");
            assert.ok(store.resolveActiveThreadByPath("/dm7k2m9p/main/claude-impl"));
        } finally {
            await orchestrator.close();
            store.close();
            await rm(repoDir, { recursive: true, force: true });
        }
    });

    it("connects HarnessClient(transportMode='devshell-rpc') over DevShell WebChannel + WebServerChannel + Endpoint /rpc stack and streams live event_delta", async () => {
        const tempWebDir = await mkdtemp(join(tmpdir(), "harness-daemon-rpc-web-"));
        await writeFile(
            join(tempWebDir, "index.html"),
            "<!doctype html><html><head><title>Harness</title></head><body>App</body></html>",
        );

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(
            new NativeDriver({
                channelFactory: () =>
                    new ScriptedModelChannel([
                        [
                            { type: "text_delta", delta: "DevShell RPC " },
                            { type: "text_delta", delta: "Reply!" },
                            { type: "done" },
                        ],
                    ]),
            }),
        );

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        const gatewayToken = "rpc-secret-token-456";
        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken,
            webDistDir: tempWebDir,
        });
        const started = await server.start();

        const client = new HarnessClient({
            baseUrl: started.url,
            token: gatewayToken,
            transportMode: "devshell-rpc",
            clientKind: "web",
        });

        const badTokenClient = new HarnessClient({
            baseUrl: started.url,
            token: "wrong-token",
            transportMode: "devshell-rpc",
            clientKind: "web",
            backoffBaseMs: 20,
            backoffMaxMs: 40,
        });

        try {
            // 1. Reverse-proxy trailing-slash asset 404 fix:
            //    - Proxied GET / with x-forwarded-prefix injects <base href="/web/extensions/harness/" />
            const proxiedHtmlRes = await fetch(`${started.url}/`, {
                headers: { "x-forwarded-prefix": "/web/extensions/harness" },
            });
            assert.equal(proxiedHtmlRes.status, 200);
            const proxiedHtml = await proxiedHtmlRes.text();
            assert.ok(proxiedHtml.includes('<base href="/web/extensions/harness/" />'));

            //    - Direct GET /web/extensions/harness without trailing slash redirects 302 -> /web/extensions/harness/
            const bareRedirectRes = await fetch(`${started.url}/web/extensions/harness`, {
                redirect: "manual",
            });
            assert.equal(bareRedirectRes.status, 302);
            assert.equal(bareRedirectRes.headers.get("location"), "/web/extensions/harness/");

            // 2. Unauthorized DevShell RPC client transitions to auth_failed cleanly
            badTokenClient.connect();
            await waitForCondition(
                () => badTokenClient.getSnapshot().connectionState === "auth_failed",
            );
            assert.equal(badTokenClient.getSnapshot().connectionState, "auth_failed");
            badTokenClient.disconnect();

            // 3. Authorized HarnessClient connects via DevShell WebChannel -> WebServerChannel -> Endpoint /rpc
            client.connect();
            await waitForCondition(
                () =>
                    client.getSnapshot().connectionState === "connected" &&
                    client.getSnapshot().shellHydrated,
            );

            // Ping RPC probe returns true
            assert.equal(await client.probeConnection(), true);

            // Execute commands over DevShell RPC
            const createdProj = (await client.createProject({
                name: "RpcProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };
            assert.ok(createdProj.projectId);

            const createdThread = (await client.createThread({
                projectId: createdProj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            assert.ok(createdThread.threadId);

            // Verify GET /api/memories returns all scopes (global + project + thread) when scope omitted
            await client.upsertMemory({
                scope: "global",
                key: "g1",
                title: "Global Mem",
                content: "global value",
            });
            await client.upsertMemory({
                scope: "project",
                projectId: createdProj.projectId,
                key: "p1",
                title: "Project Mem",
                content: "project value",
            });
            await client.upsertMemory({
                scope: "thread",
                threadId: createdThread.threadId,
                key: "t1",
                title: "Thread Mem",
                content: "thread value",
            });

            const allMemories = await client.listMemories();
            assert.equal(allMemories.length, 3);
            const scopedByProject = await client.listMemories({
                projectId: createdProj.projectId,
            });
            assert.equal(scopedByProject.length, 3);

            // Subscribe to thread and send message -> receive live event_delta over Endpoint Event port!
            client.selectThread(createdThread.threadId);
            await waitForCondition(
                () => client.getSnapshot().threadDetails[createdThread.threadId] !== undefined,
            );

            await client.sendMessage({
                threadId: createdThread.threadId,
                message: "Hello over DevShell native RPC!",
            });

            await waitForCondition(() => {
                const detail = client.getSnapshot().threadDetails[createdThread.threadId];
                if (!detail) return false;
                return (
                    detail.turns.some((t) => t.state === "completed") &&
                    detail.items.some(
                        (i) =>
                            i.kind === "assistant_message" &&
                            i.text === "DevShell RPC Reply!" &&
                            i.streaming === false,
                    )
                );
            });

            const finalDetail = client.getSnapshot().threadDetails[createdThread.threadId];
            assert.ok(finalDetail);
            assert.ok(
                finalDetail.items.some(
                    (i) =>
                        i.kind === "assistant_message" &&
                        i.text === "DevShell RPC Reply!" &&
                        i.streaming === false,
                ),
            );
        } finally {
            client.disconnect();
            badTokenClient.disconnect();
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempWebDir, { recursive: true, force: true });
        }
    });

    it("unblocks and expires pending ApprovalQueue request cleanly when AbortSignal aborts", async () => {
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store });
        await orchestrator.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "AbortProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };
            const { threadId } = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const controller = new AbortController();
            const approvalPromise = orchestrator.approvals.requestApproval(
                {
                    threadId,
                    threadPath: store.getThread(threadId)!.path,
                    source: "bridge",
                    toolName: "ds_bash_run",
                    summary: "Run command during abortable turn",
                },
                controller.signal,
            );

            assert.equal(store.listPendingApprovals(threadId).length, 1);
            const pendingId = store.listPendingApprovals(threadId)[0].id;

            // Abort signal (simulating CLI turn abort / crash)
            controller.abort(new Error("Turn aborted"));

            const decision = await approvalPromise;
            assert.equal(decision, "deny");
            assert.equal(store.listPendingApprovals(threadId).length, 0);
            assert.equal(store.getApproval(pendingId)?.status, "expired");
        } finally {
            await orchestrator.close();
            store.close();
        }
    });

    it("B-1: rejects unauthenticated webhooks, fails closed when secret unset, and blocks non-JSON CSRF POST requests", async () => {
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store });
        // Register an explicit webhook adapter WITHOUT secret to verify fail-closed behavior
        orchestrator.channels.registerAdapter(
            new WebhookChannelAdapter({ id: "no-secret-hook", name: "No Secret Hook" }),
        );
        orchestrator.channels.registerAdapter(
            new WebhookChannelAdapter({
                id: "auth-hook",
                name: "Auth Hook",
                secret: "super-secret-webhook-key",
            }),
        );
        await orchestrator.start();

        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken: "gw-token-b1",
        });
        const started = await server.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "WebhookProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            // 1. Default unauthenticated webhook is NOT auto-registered
            const defaultHookRes = await fetch(`${started.url}/api/webhooks/default-webhook`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, message: "RCE attempt" }),
            });
            assert.equal(defaultHookRes.status, 403);

            // 2. Adapter without secret fails closed
            const noSecretRes = await fetch(`${started.url}/api/webhooks/no-secret-hook`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, message: "RCE attempt" }),
            });
            assert.equal(noSecretRes.status, 403);

            // 3. Browser simple-request CSRF (text/plain Content-Type) rejected with 415
            const csrfRes = await fetch(`${started.url}/api/webhooks/auth-hook`, {
                method: "POST",
                headers: {
                    "content-type": "text/plain",
                    "x-webhook-secret": "super-secret-webhook-key",
                },
                body: JSON.stringify({ projectId, message: "CSRF" }),
            });
            assert.equal(csrfRes.status, 415);

            const cmdCsrfRes = await fetch(`${started.url}/api/commands`, {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    authorization: "Bearer gw-token-b1",
                },
                body: "type=project.create",
            });
            assert.equal(cmdCsrfRes.status, 415);

            // 4. Wrong secret rejected with 403
            const badSecretRes = await fetch(`${started.url}/api/webhooks/auth-hook`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-webhook-secret": "wrong-secret",
                },
                body: JSON.stringify({ projectId, message: "Bad secret" }),
            });
            assert.equal(badSecretRes.status, 403);

            // 5. Valid secret + application/json succeeds
            const okRes = await fetch(`${started.url}/api/webhooks/auth-hook`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-webhook-secret": "super-secret-webhook-key",
                },
                body: JSON.stringify({ projectId, message: "Valid webhook ping" }),
            });
            assert.equal(okRes.status, 200);
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
        }
    });

    it("B-2: enforces Bridge approval gating across plan/workspace-auto/full-auto and persists approve_rule + approve_project_rule", async () => {
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store });
        await orchestrator.start();

        const executedCalls: Array<{ toolName: string; input: unknown }> = [];
        const workspaceRoot = await mkdtemp(join(tmpdir(), "harness-b2-ws-"));

        const fakeSession: ControlBridgeSession = {
            instance: "local",
            workspace: workspaceRoot,
            remoteManagement: true,
            rebindWorkspace: async (nextWorkspace) => nextWorkspace,
            tools: [
                {
                    name: "ds_file_read",
                    devshellName: "file_read",
                    description: "Read file",
                    inputSchema: { type: "object", properties: { path: { type: "string" } } },
                    supportsRemote: true,
                },
                {
                    name: "ds_file_edit",
                    devshellName: "file_edit",
                    description: "Edit file",
                    inputSchema: { type: "object", properties: { path: { type: "string" } } },
                    supportsRemote: true,
                },
                {
                    name: "ds_bash_run",
                    devshellName: "bash_run",
                    description: "Run bash command",
                    inputSchema: { type: "object", properties: { command: { type: "string" } } },
                    supportsRemote: true,
                },
            ],
            callTool: async (req) => {
                executedCalls.push({ toolName: req.toolName, input: req.input });
                return { text: `ok:${req.toolName}` };
            },
            close: async () => undefined,
        };

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "ApprovalProj",
                target: { instance: "local", path: workspaceRoot },
                allowedInstances: ["local"],
            })) as { projectId: string };

            const t1 = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                approvalProfile: "plan",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const t2 = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                approvalProfile: "workspace-auto",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const surface = new BridgeToolSurface({
                session: fakeSession,
                executionMode: "devshell-strict",
                allowedInstances: ["local"],
            });

            // 1. Plan mode hides write/exec tools from tools/list AND hard-rejects if called
            const planScope = {
                threadId: t1.threadId,
                sid: t1.sid,
                selfPath: t1.path,
                projectId,
                executionMode: "devshell-strict" as const,
                approvalProfile: "plan" as const,
                workspacePath: workspaceRoot,
                primaryInstance: "local",
                allowedInstances: ["local"],
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
                toolSurface: surface,
            };
            const planToolNames = orchestrator.bridge
                .listToolsForScope(planScope)
                .map((t) => t.name);
            assert.ok(planToolNames.includes("ds_file_read"));
            assert.ok(!planToolNames.includes("ds_file_edit"));
            assert.ok(!planToolNames.includes("ds_bash_run"));

            const planCallRes = await orchestrator.bridge.callToolForScope(
                planScope,
                "ds_bash_run",
                { command: "echo hi" },
                new AbortController().signal,
            );
            assert.equal(planCallRes.isError, true);
            assert.match(planCallRes.output, /Plan mode is read-only/u);
            assert.equal(executedCalls.length, 0);

            // 2. workspace-auto auto-allows local ds_file_edit, prompts for ds_bash_run with suggestedRule
            const wsAutoScope = {
                ...planScope,
                threadId: t2.threadId,
                sid: t2.sid,
                selfPath: t2.path,
                approvalProfile: "workspace-auto" as const,
            };
            const editRes = await orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_file_edit",
                { path: "src/app.ts" },
                new AbortController().signal,
            );
            assert.equal(editRes.isError, undefined);
            assert.equal(executedCalls.length, 1);

            const bashPromise = orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_bash_run",
                { command: "pnpm test" },
                new AbortController().signal,
            );
            await waitForCondition(() => store.listPendingApprovals(t2.threadId).length === 1);
            const pendingApproval = store.listPendingApprovals(t2.threadId)[0]!;
            assert.equal(pendingApproval.toolName, "ds_bash_run");
            assert.equal(pendingApproval.suggestedRule?.pattern, "pnpm *");

            // Resolve with approve_rule -> persists session PermissionRule & emits permissions.updated
            const permEvents: string[] = [];
            const unsub = store.subscribe((env) => {
                if (env.event.type === "permissions.updated") {
                    permEvents.push(env.event.threadId ?? "project");
                }
            });
            await orchestrator.handleCommand({
                type: "approval.resolve",
                approvalId: pendingApproval.id,
                decision: "approve_rule",
            });
            unsub();
            const bashRes = await bashPromise;
            assert.equal(bashRes.isError, undefined);
            assert.ok(permEvents.includes(t2.threadId));

            // Subsequent matching `pnpm build` runs WITHOUT prompting!
            const bashRes2 = await orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_bash_run",
                { command: "pnpm build" },
                new AbortController().signal,
            );
            assert.equal(bashRes2.isError, undefined);
            assert.equal(store.listPendingApprovals(t2.threadId).length, 0);

            // Different command (`git status`) prompts -> resolve with approve_project_rule!
            const gitPromise = orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_bash_run",
                { command: "git status" },
                new AbortController().signal,
            );
            await waitForCondition(() => store.listPendingApprovals(t2.threadId).length === 1);
            const gitApproval = store.listPendingApprovals(t2.threadId)[0]!;
            await orchestrator.handleCommand({
                type: "approval.resolve",
                approvalId: gitApproval.id,
                decision: "approve_project_rule",
            });
            const gitRes = await gitPromise;
            assert.equal(gitRes.isError, undefined);

            // New thread in the same project inherits the project-scoped `git *` rule!
            const t3 = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                approvalProfile: "supervised",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };
            const t3Scope = {
                ...wsAutoScope,
                threadId: t3.threadId,
                sid: t3.sid,
                selfPath: t3.path,
                approvalProfile: "supervised" as const,
            };
            const t3GitRes = await orchestrator.bridge.callToolForScope(
                t3Scope,
                "ds_bash_run",
                { command: "git diff" },
                new AbortController().signal,
            );
            assert.equal(t3GitRes.isError, undefined);
            assert.equal(store.listPendingApprovals(t3.threadId).length, 0);

            // 3. full-auto STILL hard-rejects physical workspaceScope & allowedInstances boundary violations
            await orchestrator.handleCommand({
                type: "thread.update",
                threadId: t2.threadId,
                approvalProfile: "full-auto",
            });
            const escapeRes = await orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_file_edit",
                { path: "../../etc/passwd" },
                new AbortController().signal,
            );
            assert.equal(escapeRes.isError, true);
            assert.match(escapeRes.output, /escapes/u);

            const remoteEscapeRes = await orchestrator.bridge.callToolForScope(
                wsAutoScope,
                "ds_bash_run",
                { command: "ls", instance: "ssh-forbidden" },
                new AbortController().signal,
            );
            assert.equal(remoteEscapeRes.isError, true);
            assert.match(remoteEscapeRes.output, /instance/iu);
        } finally {
            await orchestrator.close();
            store.close();
            await rm(workspaceRoot, { recursive: true, force: true });
        }
    });

    it("B-5: enforces monotonic child attenuation (blocking devshell-strict & plan escape), IDOR memory check, and strict manage/interact ACL", async () => {
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(new NativeDriver({ channelFactory: () => new MockModelChannel() }));
        registry.register(new FakeExternalDriver("codex", false));

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        try {
            const { projectId: projA } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "StrictProj",
                target: { instance: "local", path: tmpdir() },
                defaultExecutionMode: "devshell-strict",
                defaultApprovalProfile: "plan",
                allowedInstances: ["local"],
            })) as { projectId: string };

            const { projectId: projB } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "OtherProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            // Secret memory belonging to projB
            const otherMem = (await orchestrator.handleCommand({
                type: "memory.upsert",
                scope: "project",
                projectId: projB,
                key: "secret-key",
                title: "Secret B",
                content: "Do not overwrite",
            })) as { memoryId: string };

            const parent = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projA,
                sid: "sec12345",
                executionMode: "devshell-strict",
                approvalProfile: "plan",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const parentScope = {
                threadId: parent.threadId,
                sid: parent.sid,
                selfPath: parent.path,
                projectId: projA,
                executionMode: "devshell-strict" as const,
                approvalProfile: "plan" as const,
                allowedInstances: ["local"],
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
            };

            // 1. Memory IDOR overwrite attempt must fail
            const idorRes = await orchestrator.bridge.callToolForScope(
                parentScope,
                "memory_upsert",
                {
                    id: otherMem.memoryId,
                    scope: "project",
                    key: "pwned",
                    title: "Overwritten",
                    content: "Malicious",
                },
                new AbortController().signal,
            );
            assert.equal(idorRes.isError, true);
            assert.equal(store.getMemory(otherMem.memoryId)?.content, "Do not overwrite");

            // 2. Spawn child attempting to escalate to local-hybrid + full-auto -> attenuated!
            const spawnRes = await orchestrator.bridge.callToolForScope(
                parentScope,
                "agent_spawn",
                {
                    name: "worker-1",
                    task: "Check policy",
                    driver: "codex",
                    executionMode: "local-hybrid",
                    approvalProfile: "full-auto",
                },
                new AbortController().signal,
            );
            assert.equal(spawnRes.isError, undefined);
            const spawned = JSON.parse(spawnRes.output) as { threadId: string; agent: string };
            const childThread = store.getThread(spawned.threadId)!;
            assert.equal(childThread.executionMode, "devshell-strict");
            assert.equal(childThread.approvalProfile, "plan");
            assert.deepEqual(childThread.capabilityBoundary?.allowedInstances, ["local"]);
            assert.equal(childThread.capabilityBoundary?.maxDepth, 1);

            // 3. Invalid enum on agent_spawn rejected
            const badEnumRes = await orchestrator.bridge.callToolForScope(
                parentScope,
                "agent_spawn",
                { name: "bad", task: "x", driver: "invalid-driver" },
                new AbortController().signal,
            );
            assert.equal(badEnumRes.isError, true);

            // 4. Self-targeting interact and non-descendant interrupt/manage rejected
            const selfInteract = await orchestrator.bridge.callToolForScope(
                parentScope,
                "agent_interact",
                { agent: parent.path, message: "talk to self" },
                new AbortController().signal,
            );
            assert.equal(selfInteract.isError, true);

            const childScope = {
                threadId: childThread.id,
                sid: childThread.sid,
                selfPath: childThread.path,
                parentThreadId: parent.threadId,
                parentPath: parent.path,
                projectId: projA,
                executionMode: "devshell-strict" as const,
                approvalProfile: "plan" as const,
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 1,
                canSpawn: true,
            };
            const interruptParent = await orchestrator.bridge.callToolForScope(
                childScope,
                "agent_interact",
                { agent: "parent", message: "stop!", mode: "interrupt" },
                new AbortController().signal,
            );
            assert.equal(interruptParent.isError, true);

            const manageParent = await orchestrator.bridge.callToolForScope(
                childScope,
                "agent_manage",
                { agent: "parent", action: "terminate" },
                new AbortController().signal,
            );
            assert.equal(manageParent.isError, true);
            assert.equal(manageParent.output, "Unknown Agent");

            await orchestrator.effects.drain();
        } finally {
            await orchestrator.close();
            store.close();
        }
    });

    it("B-4: queues followUp turns without clobbering active turn, supports edit/cancel queued turns, and propagates permissions to children", async () => {
        const store = new EventStore({ env: {} });
        let releaseFirstTurn!: () => void;
        const firstTurnGate = new Promise<void>((resolveGate) => {
            releaseFirstTurn = resolveGate;
        });
        let firstTurnStarted = false;
        const seenInputs: string[] = [];

        const registry = new DriverRegistry();
        registry.register(
            new NativeDriver({
                channelFactory: () => ({
                    async *stream(req) {
                        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
                        const text = lastUser?.content ?? "";
                        seenInputs.push(text);
                        if (seenInputs.length === 1) {
                            firstTurnStarted = true;
                            await firstTurnGate;
                        }
                        yield { type: "text_delta", delta: `Reply:${text}` };
                        yield { type: "done" };
                    },
                }),
            }),
        );

        const orchestrator = new HarnessOrchestrator({ store, registry });
        await orchestrator.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "QueueProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            const { threadId } = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            // Start active turn 1
            const turn1 = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "First turn",
            })) as { turnId: string };
            await waitForCondition(() => firstTurnStarted);

            const runningThread = store.getThread(threadId)!;
            assert.equal(runningThread.runState, "running");
            assert.equal(runningThread.lastTurnId, turn1.turnId);

            // Send two followUp turns while Turn 1 is active
            const turn2 = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "Second turn (original)",
                mode: "followUp",
                model: "gpt-5.4",
            })) as { turnId: string };

            const turn3 = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "Third turn (to cancel)",
                mode: "followUp",
            })) as { turnId: string };

            // Active thread runState and lastTurnId MUST NOT be clobbered!
            assert.equal(store.getThread(threadId)?.runState, "running");
            assert.equal(store.getThread(threadId)?.lastTurnId, turn1.turnId);
            assert.equal(store.listQueuedTurns(threadId).length, 2);

            // Edit Turn 2 and cancel Turn 3 while queued
            await orchestrator.handleCommand({
                type: "thread.edit_queued_turn",
                threadId,
                turnId: turn2.turnId,
                message: "Second turn (edited)",
            });
            await orchestrator.handleCommand({
                type: "thread.cancel_queued_turn",
                threadId,
                turnId: turn3.turnId,
            });
            assert.equal(store.listQueuedTurns(threadId).length, 1);
            assert.equal(store.listQueuedTurns(threadId)[0]?.inputText, "Second turn (edited)");

            // Release Turn 1 -> Turn 2 dequeues automatically with its saved model override!
            releaseFirstTurn();
            await orchestrator.effects.drain("driver", threadId);

            assert.equal(store.listQueuedTurns(threadId).length, 0);
            assert.deepEqual(seenInputs, ["First turn", "Second turn (edited)"]);
            assert.equal(store.getThread(threadId)?.model, "gpt-5.4");
            assert.equal(store.getThread(threadId)?.runState, "completed");

            // Verify thread.update propagateToChildren attenuates child permissions
            const child = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                parentThreadId: threadId,
                name: "sub",
                approvalProfile: "full-auto",
                driverInstanceId: "native-default",
            })) as { threadId: string };

            await orchestrator.handleCommand({
                type: "thread.update",
                threadId,
                approvalProfile: "plan",
                propagateToChildren: true,
            });
            assert.equal(store.getThread(child.threadId)?.approvalProfile, "plan");
        } finally {
            releaseFirstTurn();
            await orchestrator.close();
            store.close();
        }
    });

    it("B-6: agent_poll never loses child completion events under a 250 item.delta flood", async () => {
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store });
        await orchestrator.start();

        try {
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "PollProj",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };

            const parent = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                sid: "p2221234",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const child = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                parentThreadId: parent.threadId,
                name: "noisy-child",
                driverInstanceId: "native-default",
            })) as { threadId: string; sid: string; path: string };

            const startCursor = store.latestSeq;
            const now = new Date().toISOString();
            const childScope = { projectId, sid: parent.sid, threadId: child.threadId };

            store.appendEvent(
                {
                    type: "turn.started",
                    turn: {
                        id: "turn-noisy",
                        threadId: child.threadId,
                        state: "running",
                        inputText: "stream lots",
                        mode: "followUp",
                        startedAt: now,
                    },
                },
                childScope,
            );
            store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "assistant_message",
                        id: "item-noisy",
                        threadId: child.threadId,
                        turnId: "turn-noisy",
                        seq: 1,
                        text: "",
                        streaming: true,
                        createdAt: now,
                    },
                },
                childScope,
            );

            // Emit 250 item.delta events (more than the 200 poll limit!)
            for (let i = 0; i < 250; i += 1) {
                store.appendEvent(
                    {
                        type: "item.delta",
                        threadId: child.threadId,
                        turnId: "turn-noisy",
                        itemId: "item-noisy",
                        field: "text",
                        delta: "x",
                    },
                    childScope,
                );
            }

            // Emit child turn.completed AFTER the 250 deltas
            store.appendEvent(
                {
                    type: "turn.completed",
                    turn: {
                        id: "turn-noisy",
                        threadId: child.threadId,
                        state: "completed",
                        inputText: "stream lots",
                        mode: "followUp",
                        startedAt: now,
                        finishedAt: now,
                    },
                },
                childScope,
            );

            const parentScope = {
                threadId: parent.threadId,
                sid: parent.sid,
                selfPath: parent.path,
                projectId,
                executionMode: "local-hybrid" as const,
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
            };

            const pollRes = await orchestrator.bridge.callToolForScope(
                parentScope,
                "agent_poll",
                { cursor: startCursor, timeoutMs: 0 },
                new AbortController().signal,
            );
            assert.equal(pollRes.isError, undefined);
            const parsed = JSON.parse(pollRes.output) as {
                cursor: number;
                events: Array<{ kind: string; threadId: string }>;
            };
            assert.ok(
                parsed.events.some(
                    (ev) => ev.threadId === child.threadId && ev.kind === "completed",
                ),
                "agent_poll must capture child completion past 250 item.delta flood",
            );
            assert.equal(parsed.cursor, store.latestSeq);
        } finally {
            await orchestrator.close();
            store.close();
        }
    });

    it("B-7: creates worktrees outside the repo under dataDir, cleans up on terminate, and hardens VcsService against ref flags & symlinks", async () => {
        const repoDir = await mkdtemp(join(tmpdir(), "harness-b7-repo-"));
        const dataDir = await mkdtemp(join(tmpdir(), "harness-b7-data-"));
        const outsideSecret = join(dataDir, "outside-secret.txt");
        await writeFile(outsideSecret, "TOP_SECRET_DATA\n");

        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
        };

        await execFileAsync("git", ["init"], { cwd: repoDir, env: gitEnv });
        await writeFile(join(repoDir, "README.md"), "# Test\n");
        await execFileAsync("git", ["add", "README.md"], { cwd: repoDir, env: gitEnv });
        await execFileAsync("git", ["commit", "--no-verify", "-m", "chore: init"], {
            cwd: repoDir,
            env: gitEnv,
        });

        const vcs = new VcsService();
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store, vcs, dataDir });
        await orchestrator.start();

        try {
            // 1. VcsService rejects leading '-' branchName/baseRef and non-harness checkpointRef
            await assert.rejects(
                async () => await vcs.createWorktree(repoDir, "-bad-branch", join(dataDir, "wt1")),
                /Invalid branchName/u,
            );
            await assert.rejects(
                async () => await vcs.restoreCheckpoint(repoDir, "HEAD"),
                /must start with "refs\/harness\/checkpoints\/"/u,
            );

            // 2. Untracked symlink in repo MUST NOT be dereferenced by getWorkingDiff
            await symlink(outsideSecret, join(repoDir, "leak-link.txt"));
            const diff = await vcs.getWorkingDiff(repoDir);
            const linkEntry = diff.find((f) => f.path === "leak-link.txt");
            assert.ok(linkEntry);
            assert.ok(
                !linkEntry.patch.includes("TOP_SECRET_DATA"),
                "Symlink target contents must never leak into diff patch",
            );

            // 3. Worktree created via orchestrator lives OUTSIDE repoDir (inside dataDir/worktrees/...)
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "WtProj",
                target: { instance: "local", path: repoDir },
            })) as { projectId: string };

            const created = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                worktree: true,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const thread = store.getThread(created.threadId)!;
            const wtPath = thread.target.worktree?.path;
            assert.ok(wtPath);
            assert.ok(
                wtPath.startsWith(join(dataDir, "worktrees", projectId)),
                `Worktree path ${wtPath} must be under dataDir/worktrees/<projectId>`,
            );
            assert.ok(
                relative(repoDir, wtPath).startsWith(".."),
                "Worktree must live outside the source repository",
            );

            // 4. Terminating thread removes the external worktree cleanly
            await orchestrator.handleCommand({
                type: "thread.terminate",
                threadId: created.threadId,
            });
            await assert.rejects(async () => await stat(wtPath));
        } finally {
            await orchestrator.close();
            store.close();
            await rm(repoDir, { recursive: true, force: true });
            await rm(dataDir, { recursive: true, force: true });
        }
    });

    it("B-8 / B-9 / Part B: FTS5 symbol search (node:sqlite, c++), lightweight /api/health, workspace APIs, agy-acp preset, and runtime.json 0600 lifecycle", async () => {
        const wsDir = await mkdtemp(join(tmpdir(), "harness-b8-ws-"));
        const dataDir = await mkdtemp(join(tmpdir(), "harness-b8-data-"));
        await writeFile(join(wsDir, "hello.ts"), "export const answer = 42;\n");
        const outsideFile = join(dataDir, "secret.txt");
        await writeFile(outsideFile, "SECRET\n");
        await symlink(outsideFile, join(wsDir, "escape-link.txt"));

        let probeCalls = 0;
        const countingDriver: EngineDriver = {
            kind: "acp",
            capabilities: {
                streaming: true,
                thinking: false,
                resume: true,
                steer: false,
                followUp: true,
                fork: false,
                rollbackConversation: false,
                approvalInterception: true,
                mcpInjection: true,
                disableBuiltinTools: false,
                modelSelection: true,
            },
            probe: async () => {
                probeCalls += 1;
                return { available: true, version: "1.2.3", detail: "agy ready" };
            },
            runTurn: async () => ({ status: "completed", assistantText: "ok" }),
        };

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(new NativeDriver({ channelFactory: () => new MockModelChannel() }));
        registry.register(countingDriver);

        const orchestrator = new HarnessOrchestrator({ store, registry, dataDir });
        await orchestrator.start();

        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken: "tok-b8",
            dataDir,
        });
        const started = await server.start();

        try {
            // 1. agy-acp built-in preset is seeded and enabled by default
            const agyConfig = store.getDriverConfig("agy-acp");
            assert.ok(agyConfig);
            assert.equal(agyConfig.command, "agy");
            assert.deepEqual(agyConfig.args, ["acp"]);
            assert.equal(agyConfig.enabled, true);

            // 2. FTS5 + LIKE fallback handles symbol queries like `node:sqlite` and `c++`
            const now = new Date().toISOString();
            store.appendEvent({
                type: "memory.upserted",
                memory: {
                    id: "sym-1",
                    scope: "global",
                    key: "node-sqlite",
                    title: "Node Builtin",
                    content: "Use node:sqlite and avoid c++ native addons.",
                    tags: ["node:sqlite", "c++"],
                    createdAt: now,
                    updatedAt: now,
                },
            });
            assert.equal(store.searchMemories({ query: "node:sqlite" }).length, 1);
            assert.equal(store.searchMemories({ query: "c++" }).length, 1);

            // 3. Lightweight /api/health MUST NOT call driver.probe()
            const healthRes = await fetch(`${started.url}/api/health`);
            assert.equal(healthRes.status, 200);
            const healthBody = (await healthRes.json()) as {
                ok: boolean;
                pid: number;
                seq: number;
                eventLogId: string;
            };
            assert.equal(healthBody.ok, true);
            assert.equal(healthBody.pid, process.pid);
            assert.equal(probeCalls, 0, "/api/health must not spawn/probe CLIs");

            // 4. Workspace HTTP APIs: files, file (with symlink & traversal block), attachments, exec
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "WsApiProj",
                target: { instance: "local", path: wsDir },
            })) as { projectId: string };
            const { threadId } = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const authHeaders = {
                authorization: "Bearer tok-b8",
                "content-type": "application/json",
            };

            const filesRes = await fetch(`${started.url}/api/threads/${threadId}/files?q=hello`, {
                headers: authHeaders,
            });
            assert.equal(filesRes.status, 200);
            const filesJson = (await filesRes.json()) as { files: string[] };
            assert.deepEqual(filesJson.files, ["hello.ts"]);

            const fileRes = await fetch(
                `${started.url}/api/threads/${threadId}/file?path=hello.ts`,
                { headers: authHeaders },
            );
            assert.equal(fileRes.status, 200);
            const fileJson = (await fileRes.json()) as { content: string; truncated: boolean };
            assert.equal(fileJson.content, "export const answer = 42;\n");
            assert.equal(fileJson.truncated, false);

            const symlinkRes = await fetch(
                `${started.url}/api/threads/${threadId}/file?path=escape-link.txt`,
                { headers: authHeaders },
            );
            assert.equal(symlinkRes.status, 403);

            const traversalRes = await fetch(
                `${started.url}/api/threads/${threadId}/file?path=../secret.txt`,
                { headers: authHeaders },
            );
            assert.equal(traversalRes.status, 403);

            const attachRes = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({
                    name: "note.txt",
                    mimeType: "text/plain",
                    dataBase64: Buffer.from("hello attachment").toString("base64"),
                }),
            });
            assert.equal(attachRes.status, 200);
            const attachJson = (await attachRes.json()) as {
                attachment: { id: string; url: string };
            };
            const fetchAttachRes = await fetch(`${started.url}${attachJson.attachment.url}`, {
                headers: authHeaders,
            });
            assert.equal(fetchAttachRes.status, 200);
            assert.equal(await fetchAttachRes.text(), "hello attachment");

            const execRes = await fetch(`${started.url}/api/threads/${threadId}/exec`, {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ command: "printf 'hello-term'" }),
            });
            assert.equal(execRes.status, 200);
            const execJson = (await execRes.json()) as {
                stdout: string;
                exitCode: number;
            };
            assert.equal(execJson.stdout, "hello-term");
            assert.equal(execJson.exitCode, 0);

            // 5. runtime.json 0600 lifecycle + stale dead PID cleanup + CLI tokenFromEnv flag
            await writeRuntimeState(dataDir, {
                pid: process.pid,
                host: "127.0.0.1",
                port: started.port,
                url: started.url,
                wsUrl: started.wsUrl,
                rpcUrl: started.rpcUrl,
                token: "tok-b8",
                dataDir,
                startedAt: now,
            });
            const rtStat = await stat(getRuntimeStatePath(dataDir));
            assert.equal(rtStat.mode & 0o777, 0o600);
            const readAlive = await readRuntimeState(dataDir);
            assert.equal(readAlive?.pid, process.pid);

            await writeRuntimeState(dataDir, {
                pid: 999_999_999,
                host: "127.0.0.1",
                port: started.port,
                url: started.url,
                wsUrl: started.wsUrl,
                rpcUrl: started.rpcUrl,
                dataDir,
                startedAt: now,
            });
            const readStale = await readRuntimeState(dataDir);
            assert.equal(readStale, undefined, "Stale dead-PID runtime.json must auto-clean");
            await removeRuntimeState(dataDir);

            const cliEnvParsed = parseDaemonCliArgs(["--port", "0", "--json", "--watch-stdin"], {
                DEVSHELL_HARNESS_GATEWAY_TOKEN: "env-secret",
            });
            assert.equal(cliEnvParsed.tokenFromEnv, true);
            assert.equal(cliEnvParsed.watchStdin, true);
            assert.equal(cliEnvParsed.jsonReady, true);

            // 6. DemoSeed approval item seq collision fixed (seq: 6) + suggestedRule populated
            const demoSummary = await seedDemoWorkspace(orchestrator, store);
            const claudeItems = store.listItems(demoSummary.claudeThreadId);
            const approvalItem = claudeItems.find(
                (item) => item.id === `approval-item:${demoSummary.pendingApprovalId}`,
            );
            assert.equal(approvalItem?.seq, 6);
            const demoApproval = store.getApproval(demoSummary.pendingApprovalId);
            assert.equal(demoApproval?.suggestedRule?.pattern, "pnpm *");
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(wsDir, { recursive: true, force: true });
            await rm(dataDir, { recursive: true, force: true });
        }
    });
});
