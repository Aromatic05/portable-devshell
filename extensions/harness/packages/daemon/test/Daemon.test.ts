import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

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

import { seedDemoWorkspace } from "../src/DemoSeed.js";
import { EventStore } from "../src/EventStore.js";
import { HarnessOrchestrator } from "../src/Orchestrator.js";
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
                channelFactory: () => new MockModelChannel({ replyPrefix: "WS Reply:" }),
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
            assert.equal(seed.sid, "demo7k2m");
            assert.ok(store.resolveActiveThreadByPath("/demo7k2m/main/claude-impl"));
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
});
