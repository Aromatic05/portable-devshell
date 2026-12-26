import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    DEFAULT_GLOBAL_SETTINGS,
    HARNESS_PROTOCOL_VERSION,
    type ApprovalRecord,
    type BotAdapterDescriptor,
    type BotStatusEntry,
    type CapabilityBoundary,
    type DiffCommentRecord,
    type DiffFileRecord,
    type DriverStatusEntry,
    type FavoriteModelRef,
    type GlobalSettings,
    type MemoryRecord,
    type PermissionRule,
    type ProjectRecord,
    type ScheduleRecord,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type StoredEventEnvelope,
    type ThreadDetailSnapshot,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type TurnRecord,
    type UserQuestionRecord,
    type VcsMutationResult,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { ChannelBase, Endpoint, Rpc, type WebSocketClientLike } from "@portable-devshell/shared";
import {
    DevShellTransport,
    HARNESS_RPC_PORT,
    HARNESS_RPC_SERVER_HOST,
    HarnessClient,
    HarnessCommandError,
    HarnessHttpError,
    WS_READY_STATE_CLOSED,
    WS_READY_STATE_CONNECTING,
    WS_READY_STATE_OPEN,
    applyEventEnvelope,
    applyMemoriesSnapshot,
    applyShellSnapshot,
    applyThreadSnapshot,
    computeReconnectDelayMs,
    createInitialHarnessClientState,
    deriveRpcUrl,
    deriveWebSocketUrl,
    getTurnState,
    markNeedsResync,
    setActiveThread,
    type FetchLike,
    type WebSocketLike,
} from "../src/index.js";

class FakeWebSocket implements WebSocketLike {
    readonly url: string;
    readyState: number = WS_READY_STATE_CONNECTING;
    readonly sent: WsClientMessage[] = [];
    closedWith?: { code?: number; reason?: string };

    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

    constructor(url: string) {
        this.url = url;
    }

    send(data: string): void {
        if (this.readyState !== WS_READY_STATE_OPEN) {
            throw new Error("Socket is not open");
        }
        this.sent.push(JSON.parse(data) as WsClientMessage);
    }

    close(code?: number, reason?: string): void {
        if (this.readyState === WS_READY_STATE_CLOSED) {
            return;
        }
        this.readyState = WS_READY_STATE_CLOSED;
        this.closedWith = { code, reason };
        this.emit("close", { code: code ?? 1000, reason: reason ?? "", wasClean: true });
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
        let set = this.listeners.get(type);
        if (set === undefined) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.listeners.get(type)?.delete(listener);
    }

    open(): void {
        this.readyState = WS_READY_STATE_OPEN;
        this.emit("open", {});
    }

    receiveServer(message: WsServerMessage): void {
        this.emit("message", { data: JSON.stringify(message) });
    }

    drop(code = 1006, reason = "network drop"): void {
        this.readyState = WS_READY_STATE_CLOSED;
        this.emit("close", { code, reason, wasClean: false });
    }

    private emit(type: string, event: unknown): void {
        const set = this.listeners.get(type);
        if (set === undefined) {
            return;
        }
        for (const listener of Array.from(set)) {
            listener(event);
        }
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProject(id = "proj_1"): ProjectRecord {
    return {
        id,
        name: "Portable DevShell",
        target: { instance: "local", path: "/workspace" },
        defaultDriverInstanceId: "drv_native",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    };
}

function makeSession(sid = "a7k2m9", projectId = "proj_1"): SessionRecord {
    return {
        sid,
        projectId,
        title: "Main session",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    };
}

function makeThread(id = "thr_1", overrides: Partial<ThreadRecord> = {}): ThreadRecord {
    return {
        id,
        sid: "a7k2m9",
        projectId: "proj_1",
        path: "/a7k2m9/main",
        origin: "user",
        lifecycle: "alive",
        runState: "idle",
        driverInstanceId: "drv_native",
        driverKind: "native",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/workspace" },
        title: "Main thread",
        pendingApprovalCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function makeTurn(
    id = "turn_1",
    threadId = "thr_1",
    overrides: Partial<TurnRecord> = {},
): TurnRecord {
    return {
        id,
        threadId,
        state: "running",
        inputText: "Fix tests",
        mode: "followUp",
        startedAt: "2026-01-01T00:01:00.000Z",
        ...overrides,
    };
}

function makeShellSnapshot(overrides: Partial<ShellSnapshot> = {}): ShellSnapshot {
    return {
        eventLogId: "log_v1",
        seq: 10,
        projects: [makeProject()],
        sessions: [makeSession()],
        threads: [makeThread()],
        pendingApprovals: [],
        drivers: [
            {
                config: {
                    id: "drv_native",
                    name: "Native",
                    driver: "native",
                    enabled: true,
                    model: "gpt-5",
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
            },
        ],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [{ id: "ch_1", kind: "telegram", name: "Ops Bot", connected: true }],
        controlConnected: true,
        ...overrides,
    };
}

function makeThreadSnapshot(overrides: Partial<ThreadDetailSnapshot> = {}): ThreadDetailSnapshot {
    return {
        eventLogId: "log_v1",
        seq: 10,
        thread: makeThread(),
        turns: [],
        items: [],
        children: [],
        pendingApprovals: [],
        diff: [],
        diffComments: [],
        ...overrides,
    };
}

function completeHandshake(socket: FakeWebSocket, eventLogId = "log_v1", latestSeq = 10): void {
    socket.open();
    assert.equal(socket.sent[0]?.type, "hello");
    socket.receiveServer({
        type: "hello_ok",
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        eventLogId,
        latestSeq,
    });
}

describe("HarnessClient & ConnectionSupervisor", () => {
    it("completes handshake, hydrates snapshots, and streams item.delta chunks immutably", () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310/web/extensions/harness",
            token: "secret-tok",
            clientKind: "web",
            clientId: "client_1",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        // Verify unbound useSyncExternalStore compatibility
        const { subscribe, getSnapshot } = client;
        const snapshots = [getSnapshot()];
        const unsubscribe = subscribe((next) => snapshots.push(next));

        client.connect();
        assert.equal(sockets.length, 1);
        assert.equal(
            sockets[0].url,
            "ws://127.0.0.1:4310/web/extensions/harness/ws?token=secret-tok",
        );
        assert.equal(getSnapshot().connectionState, "connecting");

        completeHandshake(sockets[0], "log_v1", 10);
        assert.equal(getSnapshot().connectionState, "connected");
        assert.deepEqual(sockets[0].sent[0], {
            type: "hello",
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            clientKind: "web",
            clientId: "client_1",
        });
        assert.deepEqual(sockets[0].sent[1], {
            type: "subscribe_shell",
        });

        // Hydrate shell snapshot
        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot(),
        });

        const afterShell = getSnapshot();
        assert.equal(afterShell.eventLogId, "log_v1");
        assert.equal(afterShell.shellSeq, 10);
        assert.equal(afterShell.controlConnected, true);
        assert.equal(afterShell.projects.proj_1.name, "Portable DevShell");
        assert.equal(afterShell.sessions.a7k2m9.title, "Main session");
        assert.equal(afterShell.threads.thr_1.path, "/a7k2m9/main");
        assert.equal(afterShell.drivers.length, 1);
        assert.equal(afterShell.instances[0].name, "local");
        assert.equal(afterShell.channels[0].name, "Ops Bot");

        // Select thread -> sends subscribe_thread & hydrates detail + child family
        client.selectThread("thr_1");
        assert.deepEqual(sockets[0].sent[2], {
            type: "subscribe_thread",
            threadId: "thr_1",
        });

        const childThread = makeThread("thr_child", {
            path: "/a7k2m9/main/reviewer",
            parentThreadId: "thr_1",
            parentPath: "/a7k2m9/main",
            origin: "agent",
            driverKind: "codex",
        });

        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({ children: [childThread] }),
        });

        assert.equal(getSnapshot().threads.thr_child.path, "/a7k2m9/main/reviewer");
        assert.ok(getSnapshot().threadDetails.thr_1);

        // Stream turn start, thinking, assistant message, tool call, approval, memory, checkpoint, diff comment
        const thinkingItem: StepItem = {
            kind: "thinking",
            id: "item_think",
            threadId: "thr_1",
            turnId: "turn_1",
            seq: 12,
            text: "Plan: ",
            streaming: true,
            createdAt: "2026-01-01T00:01:01.000Z",
        };
        const assistantItem: StepItem = {
            kind: "assistant_message",
            id: "item_msg",
            threadId: "thr_1",
            turnId: "turn_1",
            seq: 14,
            text: "Hello",
            streaming: true,
            createdAt: "2026-01-01T00:01:02.000Z",
        };
        const toolItem: StepItem = {
            kind: "tool_call",
            id: "item_tool",
            threadId: "thr_1",
            turnId: "turn_1",
            seq: 17,
            callId: "call_1",
            toolName: "ds_bash_run",
            source: "bridge",
            input: { command: "pnpm test" },
            status: "running",
            createdAt: "2026-01-01T00:01:03.000Z",
        };
        const approval: ApprovalRecord = {
            id: "appr_1",
            threadId: "thr_1",
            threadPath: "/a7k2m9/main",
            turnId: "turn_1",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Run pnpm test",
            status: "pending",
            createdAt: "2026-01-01T00:01:04.000Z",
        };
        const approvalItem: StepItem = {
            kind: "approval",
            id: "item_appr",
            threadId: "thr_1",
            turnId: "turn_1",
            seq: 20,
            approvalId: "appr_1",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Run pnpm test",
            status: "pending",
            createdAt: "2026-01-01T00:01:04.000Z",
        };
        const memory: MemoryRecord = {
            id: "mem_1",
            scope: "project",
            projectId: "proj_1",
            key: "style",
            title: "Formatting",
            content: "Use 4-space indentation",
            tags: ["lint"],
            createdAt: "2026-01-01T00:01:05.000Z",
            updatedAt: "2026-01-01T00:01:05.000Z",
        };
        const diffComment: DiffCommentRecord = {
            id: "dc_1",
            threadId: "thr_1",
            filePath: "src/Transport.ts",
            line: 42,
            body: "Add jitter test",
            resolved: false,
            createdAt: "2026-01-01T00:01:06.000Z",
        };

        const envelopes: StoredEventEnvelope[] = [
            {
                seq: 11,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:00.000Z",
                threadId: "thr_1",
                event: { type: "turn.started", turn: makeTurn() },
            },
            {
                seq: 12,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:01.000Z",
                threadId: "thr_1",
                event: { type: "item.appended", item: thinkingItem },
            },
            {
                seq: 13,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:01.500Z",
                threadId: "thr_1",
                event: {
                    type: "item.delta",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    itemId: "item_think",
                    field: "text",
                    delta: "run tests",
                    streaming: false,
                },
            },
            {
                seq: 14,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:02.000Z",
                threadId: "thr_1",
                event: { type: "item.appended", item: assistantItem },
            },
            {
                seq: 15,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:02.200Z",
                threadId: "thr_1",
                event: {
                    type: "item.delta",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    itemId: "item_msg",
                    field: "text",
                    delta: ", world",
                },
            },
            {
                seq: 16,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:02.400Z",
                threadId: "thr_1",
                event: {
                    type: "item.delta",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    itemId: "item_msg",
                    field: "text",
                    delta: "!",
                    streaming: false,
                },
            },
            {
                seq: 17,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:03.000Z",
                threadId: "thr_1",
                event: { type: "item.appended", item: toolItem },
            },
            {
                seq: 18,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:03.500Z",
                threadId: "thr_1",
                event: {
                    type: "item.delta",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    itemId: "item_tool",
                    field: "output",
                    delta: "pass 1\n",
                },
            },
            {
                seq: 19,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:03.800Z",
                threadId: "thr_1",
                event: {
                    type: "item.delta",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    itemId: "item_tool",
                    field: "output",
                    delta: "pass 2\n",
                    status: "completed",
                    durationMs: 320,
                },
            },
            {
                seq: 20,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:04.000Z",
                threadId: "thr_1",
                event: { type: "item.appended", item: approvalItem },
            },
            {
                seq: 21,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:04.100Z",
                threadId: "thr_1",
                event: { type: "approval.requested", approval },
            },
            {
                seq: 22,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:05.000Z",
                event: { type: "memory.upserted", memory },
            },
            {
                seq: 23,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:06.000Z",
                threadId: "thr_1",
                event: { type: "diff.comment_added", comment: diffComment },
            },
            {
                seq: 24,
                eventLogId: "log_v1",
                timestamp: "2026-01-01T00:01:07.000Z",
                threadId: "thr_1",
                event: {
                    type: "checkpoint.recorded",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    checkpointRef: "refs/harness/checkpoints/thr_1/turn_1",
                },
            },
        ];

        sockets[0].receiveServer({ type: "event_delta", events: envelopes });

        const mid = getSnapshot();
        assert.equal(mid.shellSeq, 24);
        assert.equal(mid.threads.thr_1.runState, "running");
        assert.equal(mid.threads.thr_1.pendingApprovalCount, 1);
        assert.equal(mid.pendingApprovals.appr_1.toolName, "ds_bash_run");
        assert.equal(mid.memories.mem_1.title, "Formatting");

        const detail = mid.threadDetails.thr_1;
        assert.equal(detail.seq, 24);
        assert.equal(detail.turns[0].checkpointRef, "refs/harness/checkpoints/thr_1/turn_1");
        assert.equal(detail.diffComments.length, 1);
        assert.equal(detail.diffComments[0].body, "Add jitter test");

        const thinkRes = detail.items.find((i) => i.id === "item_think");
        assert.equal(thinkRes?.kind, "thinking");
        if (thinkRes?.kind === "thinking") {
            assert.equal(thinkRes.text, "Plan: run tests");
            assert.equal(thinkRes.streaming, false);
        }

        const msgRes = detail.items.find((i) => i.id === "item_msg");
        assert.equal(msgRes?.kind, "assistant_message");
        if (msgRes?.kind === "assistant_message") {
            assert.equal(msgRes.text, "Hello, world!");
            assert.equal(msgRes.streaming, false);
        }

        const toolRes = detail.items.find((i) => i.id === "item_tool");
        assert.equal(toolRes?.kind, "tool_call");
        if (toolRes?.kind === "tool_call") {
            assert.equal(toolRes.output, "pass 1\npass 2\n");
            assert.equal(toolRes.status, "completed");
            assert.equal(toolRes.durationMs, 320);
        }

        // Resolve approval, delete memory, complete turn
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 25,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:01:08.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "approval.resolved",
                        approval: {
                            ...approval,
                            status: "approved",
                            decision: "approve",
                            resolvedAt: "2026-01-01T00:01:08.000Z",
                        },
                    },
                },
                {
                    seq: 26,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:01:09.000Z",
                    event: { type: "memory.deleted", memoryId: "mem_1" },
                },
                {
                    seq: 27,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:01:10.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "turn.completed",
                        turn: makeTurn("turn_1", "thr_1", {
                            state: "completed",
                            checkpointRef: "refs/harness/checkpoints/thr_1/turn_1",
                            finishedAt: "2026-01-01T00:01:10.000Z",
                        }),
                    },
                },
            ],
        });

        const finalState = getSnapshot();
        assert.equal(finalState.threads.thr_1.pendingApprovalCount, 0);
        assert.equal(finalState.pendingApprovals.appr_1, undefined);
        assert.equal(finalState.memories.mem_1, undefined);
        assert.equal(finalState.threads.thr_1.runState, "completed");
        const resolvedApprItem = finalState.threadDetails.thr_1.items.find(
            (i) => i.id === "item_appr",
        );
        assert.equal(resolvedApprItem?.kind, "approval");
        if (resolvedApprItem?.kind === "approval") {
            assert.equal(resolvedApprItem.status, "approved");
            assert.equal(resolvedApprItem.decision, "approve");
        }

        // Switching away unsubscribes previous thread while retaining short-lived cache
        client.selectThread("thr_child");
        assert.deepEqual(sockets[0].sent[3], {
            type: "unsubscribe_thread",
            threadId: "thr_1",
        });
        assert.deepEqual(sockets[0].sent[4], {
            type: "subscribe_thread",
            threadId: "thr_child",
        });
        assert.ok(getSnapshot().threadDetails.thr_1, "cached detail retained for instant back nav");

        // Switching back re-subscribes with cached cursor
        client.selectThread("thr_1");
        assert.deepEqual(sockets[0].sent[5], {
            type: "unsubscribe_thread",
            threadId: "thr_child",
        });
        assert.deepEqual(sockets[0].sent[6], {
            type: "subscribe_thread",
            threadId: "thr_1",
            cursor: { eventLogId: "log_v1", seq: 27 },
        });

        assert.ok(snapshots.length > 5);
        unsubscribe();
        client.disconnect();
    });

    it("deduplicates stale (seq, eventLogId) events and triggers resync when eventLogId changes", async () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            backoffBaseMs: 20,
            backoffMaxMs: 50,
            random: () => 0.5,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        client.connect();
        completeHandshake(sockets[0], "log_A", 10);
        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot({ eventLogId: "log_A", seq: 10 }),
        });

        client.selectThread("thr_1");
        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({
                eventLogId: "log_A",
                seq: 10,
                items: [
                    {
                        kind: "assistant_message",
                        id: "msg_1",
                        threadId: "thr_1",
                        turnId: "turn_1",
                        seq: 10,
                        text: "Base",
                        streaming: true,
                        createdAt: "2026-01-01T00:00:00.000Z",
                    },
                ],
            }),
        });

        // Apply seq 11 once
        const delta11: StoredEventEnvelope = {
            seq: 11,
            eventLogId: "log_A",
            timestamp: "2026-01-01T00:01:00.000Z",
            threadId: "thr_1",
            event: {
                type: "item.delta",
                threadId: "thr_1",
                turnId: "turn_1",
                itemId: "msg_1",
                field: "text",
                delta: " + chunk",
            },
        };
        sockets[0].receiveServer({ type: "event_delta", events: [delta11] });
        const stateAfter11 = client.getSnapshot();
        assert.equal(stateAfter11.shellSeq, 11);

        // Re-deliver stale seq 11 and seq 9 -> strictly ignored (exact same reference!)
        sockets[0].receiveServer({
            type: "event_delta",
            events: [delta11, { ...delta11, seq: 9 }],
        });
        assert.equal(client.getSnapshot(), stateAfter11);
        const msgItem = client.getSnapshot().threadDetails.thr_1.items[0];
        assert.equal(msgItem.kind, "assistant_message");
        if (msgItem.kind === "assistant_message") {
            assert.equal(msgItem.text, "Base + chunk");
        }

        // Now deliver an event with a DIFFERENT eventLogId -> flags needsResync & triggers fresh subscribe_shell + subscribe_thread
        const sentBeforeResync = sockets[0].sent.length;
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 1,
                    eventLogId: "log_B",
                    timestamp: "2026-01-01T00:02:00.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "item.delta",
                        threadId: "thr_1",
                        turnId: "turn_1",
                        itemId: "msg_1",
                        field: "text",
                        delta: " SHOULD_NOT_APPLY",
                    },
                },
            ],
        });

        assert.equal(client.getSnapshot().needsResync, true);
        assert.equal(client.getSnapshot().eventLogId, "log_A");
        assert.deepEqual(sockets[0].sent.slice(sentBeforeResync), [
            { type: "subscribe_shell" },
            { type: "subscribe_thread", threadId: "thr_1" },
        ]);

        // Fresh snapshot for log_B clears needsResync and evicts stale log_A thread detail
        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot({ eventLogId: "log_B", seq: 3 }),
        });
        assert.equal(client.getSnapshot().needsResync, false);
        assert.equal(client.getSnapshot().eventLogId, "log_B");
        assert.equal(client.getSnapshot().shellSeq, 3);
        assert.equal(client.getSnapshot().threadDetails.thr_1, undefined);

        // Reconnect with SAME eventLogId sends cursor; reconnect with NEW eventLogId omits cursor
        sockets[0].drop(1006, "blip");
        await sleep(40);
        assert.equal(sockets.length, 2);
        completeHandshake(sockets[1], "log_B", 5);
        assert.deepEqual(sockets[1].sent[1], {
            type: "subscribe_shell",
            cursor: { eventLogId: "log_B", seq: 3 },
        });
        assert.deepEqual(sockets[1].sent[2], {
            type: "subscribe_thread",
            threadId: "thr_1",
        });

        sockets[1].drop(1006, "server reset");
        await sleep(70);
        assert.equal(sockets.length, 3);
        completeHandshake(sockets[2], "log_C", 1);
        assert.equal(client.getSnapshot().needsResync, true);
        assert.deepEqual(sockets[2].sent[1], {
            type: "subscribe_shell",
        });

        client.disconnect();
    });

    it("correlates sendCommand by requestId, handles command_error, and never auto-replays on disconnect", async () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            backoffBaseMs: 20,
            backoffMaxMs: 40,
            commandTimeoutMs: 500,
            random: () => 0.25,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        // Rejects immediately when disconnected
        await assert.rejects(
            () => client.abortThread("thr_1"),
            /Cannot send command "thread\.abort" while connection is disconnected/,
        );

        client.connect();
        completeHandshake(sockets[0]);

        // Issue two concurrent commands and answer out-of-order
        const p1 = client.createProject({
            name: "Alpha",
            target: { instance: "local", path: "/alpha" },
        });
        const p2 = client.sendMessage({
            threadId: "thr_1",
            message: "Hello",
            mode: "steer",
        });

        const cmdFrames = sockets[0].sent.filter(
            (m): m is Extract<WsClientMessage, { type: "command" }> => m.type === "command",
        );
        assert.equal(cmdFrames.length, 2);
        assert.equal(cmdFrames[0].command.type, "project.create");
        assert.equal(cmdFrames[1].command.type, "thread.send");
        assert.notEqual(cmdFrames[0].requestId, cmdFrames[1].requestId);

        // Answer second command with error, first with ack
        sockets[0].receiveServer({
            type: "command_error",
            requestId: cmdFrames[1].requestId,
            code: "STEER_UNSUPPORTED",
            message: "Driver does not support steer",
            detail: { driver: "acp" },
        });
        sockets[0].receiveServer({
            type: "command_ack",
            requestId: cmdFrames[0].requestId,
            result: { projectId: "proj_alpha" },
        });

        assert.deepEqual(await p1, { projectId: "proj_alpha" });
        await assert.rejects(
            () => p2,
            (error: unknown) => {
                assert.ok(error instanceof HarnessCommandError);
                assert.equal(error.code, "STEER_UNSUPPORTED");
                assert.equal(error.requestId, cmdFrames[1].requestId);
                assert.deepEqual(error.detail, { driver: "acp" });
                return true;
            },
        );

        // In-flight mutation rejects on disconnect and is NEVER replayed after reconnect
        const pendingMutation = client.terminateThread("thr_1", "done");
        const countBeforeDrop = sockets[0].sent.length;
        assert.equal(countBeforeDrop, 5); // hello, subscribe_shell, 3 commands

        sockets[0].drop(1006, "socket died");
        await assert.rejects(() => pendingMutation, /Connection lost before command ack/);

        await sleep(40);
        assert.equal(sockets.length, 2);
        completeHandshake(sockets[1]);
        // Only hello + subscribe_shell were sent on the new socket — NO replayed command!
        assert.deepEqual(
            sockets[1].sent.map((m) => m.type),
            ["hello", "subscribe_shell"],
        );

        // Verify remaining convenience commands serialize cleanly
        const conveniencePromises = [
            client.createThread({ projectId: "proj_1", title: "T" }),
            client.abortThread("thr_1"),
            client.rollbackThread("thr_1", "turn_1"),
            client.switchDriver("thr_1", "drv_codex", "o3"),
            client.resolveApproval("appr_1", "approve", "looks safe"),
            client.upsertMemory({
                scope: "global",
                key: "pref",
                title: "Pref",
                content: "Concise",
            }),
            client.deleteMemory("mem_1"),
            client.addDiffComment({
                threadId: "thr_1",
                filePath: "a.ts",
                line: 10,
                body: "nit",
                sendToAgent: true,
            }),
            client.upsertDriver({
                id: "drv_2",
                name: "Claude",
                driver: "claude",
                enabled: true,
            }),
            client.upsertSchedule({
                projectId: "proj_1",
                name: "Nightly",
                cronExpr: "0 2 * * *",
                prompt: "Run checks",
                enabled: true,
            }),
        ];

        const batchFrames = sockets[1].sent.filter(
            (m): m is Extract<WsClientMessage, { type: "command" }> => m.type === "command",
        );
        assert.deepEqual(
            batchFrames.map((f) => f.command.type),
            [
                "thread.create",
                "thread.abort",
                "thread.rollback",
                "thread.switch_driver",
                "approval.resolve",
                "memory.upsert",
                "memory.delete",
                "diff.add_comment",
                "driver.upsert",
                "schedule.upsert",
            ],
        );

        for (const frame of batchFrames) {
            sockets[1].receiveServer({
                type: "command_ack",
                requestId: frame.requestId,
                result: { ok: true },
            });
        }
        await Promise.all(conveniencePromises);

        // Command timeout test
        await assert.rejects(
            () => client.abortThread("thr_1", { timeoutMs: 25 }),
            /timed out after 25ms/,
        );

        client.disconnect();
    });

    it("probes healthy sockets without replacing them and replaces dead sockets on probe timeout", async () => {
        const sockets: FakeWebSocket[] = [];
        let nowMs = 1_000;
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            probeTimeoutMs: 40,
            now: () => nowMs,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        client.connect();
        completeHandshake(sockets[0]);

        // Healthy probe: sends ping, receives pong, keeps socket[0]
        const healthyPromise = client.probeConnection();
        const pingMsg = sockets[0].sent.find(
            (m): m is Extract<WsClientMessage, { type: "ping" }> => m.type === "ping",
        );
        assert.ok(pingMsg);
        assert.equal(pingMsg.ts, 1_000);
        sockets[0].receiveServer({ type: "pong", ts: 1_000, serverTs: 1_005 });

        const isHealthy = await healthyPromise;
        assert.equal(isHealthy, true);
        assert.equal(sockets.length, 1);
        assert.equal(sockets[0].readyState, WS_READY_STATE_OPEN);

        // Dead socket probe: no pong arrives -> resolves false, closes dead socket, spawns replacement
        nowMs = 2_000;
        const deadPromise = client.probeConnection();
        const deadResult = await deadPromise;
        assert.equal(deadResult, false);
        assert.equal(sockets[0].readyState, WS_READY_STATE_CLOSED);
        assert.equal(sockets.length, 2);
        assert.equal(client.getSnapshot().connectionState, "reconnecting");

        completeHandshake(sockets[1]);
        assert.equal(client.getSnapshot().connectionState, "connected");

        client.disconnect();
    });

    it("stops retrying on auth_failed close codes and computes capped jittered backoff", () => {
        // Pure backoff verification
        assert.equal(
            computeReconnectDelayMs(1, 400, 15_000, () => 0),
            200,
        );
        assert.equal(
            computeReconnectDelayMs(1, 400, 15_000, () => 1),
            400,
        );
        assert.equal(
            computeReconnectDelayMs(2, 400, 15_000, () => 1),
            800,
        );
        assert.equal(
            computeReconnectDelayMs(10, 400, 15_000, () => 1),
            15_000,
        );
        assert.equal(
            computeReconnectDelayMs(10, 400, 15_000, () => 0),
            7_500,
        );

        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "https://dev.example.com/web/extensions/harness/",
            backoffBaseMs: 10,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        assert.equal(
            deriveWebSocketUrl("https://dev.example.com/web/extensions/harness/"),
            "wss://dev.example.com/web/extensions/harness/ws",
        );

        client.connect();
        sockets[0].open();
        sockets[0].drop(4401, "Invalid gateway token");

        assert.equal(client.getSnapshot().connectionState, "auth_failed");
        assert.equal(client.getSnapshot().connectionError, "Invalid gateway token");
        assert.equal(sockets.length, 1);

        client.disconnect();
    });

    it("supports HTTP helper endpoints with auth headers and typed error handling", async () => {
        const requests: Array<{ url: string; headers?: Record<string, string> }> = [];
        const mockFetch: FetchLike = async (input, init) => {
            requests.push({ url: input, headers: init?.headers });
            if (input.endsWith("/api/health")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({ ok: true, version: "0.1.0", eventLogId: "log_1" }),
                    text: async () => "",
                };
            }
            if (input.includes("/api/threads/search")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({ threads: [makeThread("thr_search")] }),
                    text: async () => "",
                };
            }
            if (input.includes("/api/threads/thr_1")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => makeThreadSnapshot(),
                    text: async () => "",
                };
            }
            if (input.includes("/api/memories")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        memories: [
                            {
                                id: "mem_1",
                                scope: "project",
                                projectId: "proj_1",
                                key: "k",
                                title: "T",
                                content: "C",
                                tags: [],
                                createdAt: "2026-01-01T00:00:00.000Z",
                                updatedAt: "2026-01-01T00:00:00.000Z",
                            },
                        ],
                    }),
                    text: async () => "",
                };
            }
            return {
                ok: false,
                status: 404,
                statusText: "Not Found",
                json: async () => ({}),
                text: async () => "not found",
            };
        };

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310/",
            getToken: () => "tok_123",
            fetch: mockFetch,
        });

        const health = await client.getHealth();
        assert.equal(health.ok, true);
        assert.equal(requests[0].headers?.authorization, "Bearer tok_123");

        const detail = await client.getThreadDetail("thr_1");
        assert.equal(detail.thread.id, "thr_1");

        const memories = await client.listMemories({
            scope: "project",
            projectId: "proj_1",
            query: "style",
            limit: 5,
        });
        assert.equal(memories.length, 1);
        assert.equal(
            requests[2].url,
            "http://127.0.0.1:4310/api/memories?scope=project&projectId=proj_1&q=style&limit=5",
        );

        const threads = await client.searchThreads({
            query: "fix",
            projectId: "proj_1",
            limit: 10,
        });
        assert.equal(threads[0].id, "thr_search");
        assert.equal(
            requests[3].url,
            "http://127.0.0.1:4310/api/threads/search?q=fix&projectId=proj_1&limit=10",
        );

        await assert.rejects(
            () => client.getThreadDetail("missing"),
            (error: unknown) => {
                assert.ok(error instanceof HarnessHttpError);
                assert.equal(error.status, 404);
                assert.equal(error.body, "not found");
                return true;
            },
        );
    });

    it("pure projection reducer preserves immutability for thread.terminated and turn.state_changed", () => {
        let state = createInitialHarnessClientState();
        state = applyShellSnapshot(state, makeShellSnapshot());
        state = applyThreadSnapshot(
            state,
            makeThreadSnapshot({
                turns: [makeTurn("turn_1", "thr_1", { state: "starting" })],
            }),
        );

        const before = state;
        state = applyEventEnvelope(state, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:02:00.000Z",
            threadId: "thr_1",
            event: {
                type: "turn.state_changed",
                threadId: "thr_1",
                turnId: "turn_1",
                state: "failed",
                error: "provider crashed",
            },
        });
        state = applyEventEnvelope(state, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:03:00.000Z",
            threadId: "thr_1",
            event: {
                type: "thread.terminated",
                threadId: "thr_1",
                path: "/a7k2m9/main",
                reason: "user closed",
            },
        });

        assert.equal(before.threads.thr_1.lifecycle, "alive");
        assert.equal(before.threadDetails.thr_1.turns[0].state, "starting");
        assert.equal(state.threads.thr_1.lifecycle, "terminated");
        assert.equal(state.threads.thr_1.runState, "failed");
        assert.equal(state.threadDetails.thr_1.turns[0].state, "failed");
        assert.equal(state.threadDetails.thr_1.turns[0].error, "provider crashed");
    });

    it("hydrates memories into state.memories and removes them cleanly on live memory.deleted (no zombies)", async () => {
        const sockets: FakeWebSocket[] = [];
        const mem1: MemoryRecord = {
            id: "mem_1",
            scope: "global",
            key: "rule",
            title: "Rule 1",
            content: "Always check types",
            tags: ["ts"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const mem2: MemoryRecord = {
            id: "mem_2",
            scope: "project",
            projectId: "proj_1",
            key: "build",
            title: "Build cmd",
            content: "pnpm build",
            tags: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310///",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
            fetch: async () => ({
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => ({ memories: [mem1, mem2] }),
                text: async () => "",
            }),
        });

        client.connect();
        completeHandshake(sockets[0], "log_v1", 10);
        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot(),
        });

        await client.refreshMemories();
        assert.equal(Object.keys(client.getSnapshot().memories).length, 2);
        assert.equal(client.getSnapshot().memories.mem_1.title, "Rule 1");

        // Live memory.deleted removes mem_1 directly from single source of truth
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 11,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:02:00.000Z",
                    event: { type: "memory.deleted", memoryId: "mem_1" },
                },
            ],
        });

        assert.equal(client.getSnapshot().memories.mem_1, undefined);
        assert.equal(client.getSnapshot().memories.mem_2.title, "Build cmd");

        // Pure applyMemoriesSnapshot replaces memories cleanly
        const replaced = applyMemoriesSnapshot(client.getSnapshot(), [mem1]);
        assert.deepEqual(Object.keys(replaced.memories), ["mem_1"]);

        client.disconnect();
    });

    it("does not lose messages when switching away from running Thread T1 and switching back", () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        const thread1 = makeThread("thr_1");
        const thread2 = makeThread("thr_2", { path: "/a7k2m9/main/worker", title: "Worker" });

        client.connect();
        completeHandshake(sockets[0], "log_v1", 10);
        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot({ threads: [thread1, thread2] }),
        });

        // Select Thread T1 and hydrate up to seq 11
        client.selectThread("thr_1");
        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({
                seq: 11,
                thread: thread1,
                turns: [makeTurn("turn_1", "thr_1", { state: "running" })],
            }),
        });
        assert.equal(client.getSnapshot().threadDetails.thr_1.seq, 11);

        // Switch away to Thread T2 -> unsubscribes T1 while T1 continues running in background
        client.selectThread("thr_2");
        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({ seq: 11, thread: thread2 }),
        });

        // While on T2, T1 emits item.appended at seq 12..19 (NOT sent because T1 unsubscribed),
        // then turn.completed at seq 20 (shell-relevant -> IS sent to client!)
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 20,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:05:00.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "turn.completed",
                        turn: makeTurn("turn_1", "thr_1", {
                            state: "completed",
                            finishedAt: "2026-01-01T00:05:00.000Z",
                        }),
                    },
                },
            ],
        });

        // Shell thread status updates to completed, AND stale cached detail for T1 is evicted
        // rather than advancing its seq to 20 (which would skip seq 12..19!)
        assert.equal(client.getSnapshot().threads.thr_1.runState, "completed");
        assert.equal(client.getSnapshot().threadDetails.thr_1, undefined);

        // Switching back to T1 MUST subscribe WITHOUT cursor so server sends fresh snapshot with seq 12..20
        const sentBeforeReturn = sockets[0].sent.length;
        client.selectThread("thr_1");
        assert.deepEqual(sockets[0].sent.slice(sentBeforeReturn), [
            { type: "unsubscribe_thread", threadId: "thr_2" },
            { type: "subscribe_thread", threadId: "thr_1" },
        ]);

        client.disconnect();
    });

    it("prevents ghost child threads on resync and guards shellHydrated against out-of-order thread_snapshot", () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            backoffBaseMs: 15,
            backoffMaxMs: 30,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        // Cold-start ordering: thread_snapshot arrives BEFORE initial shell_snapshot
        client.connect();
        completeHandshake(sockets[0], "log_v1", 10);
        client.selectThread("thr_1");

        const ghostChild = makeThread("thr_ghost", {
            path: "/a7k2m9/main/ghost",
            parentThreadId: "thr_other",
            parentPath: "/a7k2m9/other",
            origin: "agent",
        });

        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({
                eventLogId: "log_v1",
                seq: 10,
                children: [ghostChild],
            }),
        });
        assert.equal(client.getSnapshot().shellHydrated, false);

        // If connection drops before initial shell_snapshot arrived, reconnect MUST still request full shell_snapshot (no cursor)
        sockets[0].drop(1006, "drop before shell snapshot");
        // Verify pure reducer drops non-active ghost children on applyShellSnapshot
        let state = createInitialHarnessClientState();
        state = setActiveThread(state, "thr_1");
        state = applyThreadSnapshot(state, makeThreadSnapshot({ children: [ghostChild] }));
        assert.ok(state.threads.thr_ghost);
        assert.equal(state.shellHydrated, false);

        state = applyShellSnapshot(state, makeShellSnapshot({ threads: [makeThread("thr_1")] }));
        assert.equal(state.shellHydrated, true);
        assert.equal(state.threads.thr_ghost, undefined);
        assert.ok(state.threads.thr_1);

        client.disconnect();
    });

    it("uses valid close code 4000 on handshake timeout, respects case-insensitive Authorization header, and refreshes dynamic token on reconnect", async () => {
        const sockets: FakeWebSocket[] = [];
        let currentToken = "tok_initial";
        const seenHeaders: Array<Record<string, string> | undefined> = [];

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310///",
            getToken: () => currentToken,
            headers: { Authorization: "Bearer custom-override" },
            handshakeTimeoutMs: 30,
            backoffBaseMs: 20,
            backoffMaxMs: 40,
            random: () => 0.5,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
            fetch: async (_input, init) => {
                seenHeaders.push(init?.headers);
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({ ok: true }),
                    text: async () => "",
                };
            },
        });

        assert.equal(
            deriveRpcUrl("https://dev.example.com/web/extensions/harness///", "abc"),
            "wss://dev.example.com/web/extensions/harness/rpc?token=abc",
        );

        await client.getHealth();
        assert.equal(seenHeaders[0]?.Authorization, "Bearer custom-override");
        assert.equal(seenHeaders[0]?.authorization, undefined);

        // Open socket, never send hello_ok -> handshake timeout closes with valid 4000 (not 1006!)
        client.connect();
        assert.equal(sockets[0].url, "ws://127.0.0.1:4310/ws?token=tok_initial");
        sockets[0].open();

        // Update dynamic token before reconnect fires
        currentToken = "tok_refreshed";
        await sleep(90);

        assert.equal(sockets[0].closedWith?.code, 4000);
        assert.ok(sockets.length >= 2);
        assert.equal(sockets[1].url, "ws://127.0.0.1:4310/ws?token=tok_refreshed");

        client.disconnect();
    });

    it("hydrates Wave 2 snapshot fields and reduces all new event variants immutably", () => {
        const schedule1: ScheduleRecord = {
            id: "sched_1",
            projectId: "proj_1",
            name: "Nightly",
            cronExpr: "0 2 * * *",
            prompt: "Run lint",
            enabled: true,
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const schedule2: ScheduleRecord = {
            id: "sched_2",
            projectId: "proj_1",
            name: "Weekly",
            cronExpr: "0 3 * * 0",
            prompt: "Audit deps",
            enabled: false,
            createdAt: "2026-01-02T00:00:00.000Z",
        };
        const fav1: FavoriteModelRef = { driverInstanceId: "drv_native", model: "gpt-5" };
        const fav2: FavoriteModelRef = { driverInstanceId: "drv_claude", model: "claude-sonnet-4" };
        const skill1: SlashCommandDescriptor = {
            name: "review",
            description: "Review staged diff",
            source: "skill",
        };
        const threadCmd: SlashCommandDescriptor = {
            name: "compact",
            description: "Compact context",
            source: "harness",
        };
        const sessionRule: PermissionRule = {
            id: "rule_sess_1",
            scope: "session",
            threadId: "thr_1",
            toolName: "ds_bash_run",
            pattern: "pnpm test*",
            action: "allow",
            label: "Allow pnpm test",
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const projectRule: PermissionRule = {
            id: "rule_proj_1",
            scope: "project",
            projectId: "proj_1",
            toolName: "ds_file_edit",
            action: "allow",
            label: "Allow file edits",
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const boundary: CapabilityBoundary = {
            executionMode: "devshell-strict",
            workspaceScope: "worktree-only",
            canSpawn: false,
            maxDepth: 1,
        };

        const thr1 = makeThread("thr_1", {
            runState: "running",
            lastTurnId: "turn_active",
        });
        const thr2 = makeThread("thr_2", { path: "/a7k2m9/other" });

        const appr1: ApprovalRecord = {
            id: "appr_1",
            threadId: "thr_1",
            threadPath: "/a7k2m9/main",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Run test",
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const appr2: ApprovalRecord = {
            id: "appr_2",
            threadId: "thr_2",
            threadPath: "/a7k2m9/other",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Other approval",
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
        };

        let state = createInitialHarnessClientState();
        state = applyShellSnapshot(
            state,
            makeShellSnapshot({
                threads: [thr1, thr2],
                pendingApprovals: [appr1, appr2],
                schedules: [schedule1],
                favoriteModels: [fav1],
                skills: [skill1],
            }),
        );

        assert.equal(state.schedules.sched_1.name, "Nightly");
        assert.deepEqual(state.favoriteModels, [fav1]);
        assert.deepEqual(state.skills, [skill1]);

        state = setActiveThread(state, "thr_1");
        const initialQueued = makeTurn("turn_q0", "thr_1", {
            state: "queued",
            inputText: "Existing queued",
        });
        const turn1 = makeTurn("turn_active", "thr_1", { state: "running" });
        const turn2 = makeTurn("turn_2", "thr_1", { state: "completed" });
        const item1: StepItem = {
            kind: "user_message",
            id: "item_1",
            threadId: "thr_1",
            turnId: "turn_active",
            seq: 10,
            text: "Keep me",
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const item2: StepItem = {
            kind: "assistant_message",
            id: "item_2",
            threadId: "thr_1",
            turnId: "turn_2",
            seq: 10,
            text: "Remove me",
            createdAt: "2026-01-01T00:00:01.000Z",
        };
        const comment1: DiffCommentRecord = {
            id: "dc_1",
            threadId: "thr_1",
            filePath: "src/Client.ts",
            line: 12,
            body: "Looks good?",
            resolved: false,
            createdAt: "2026-01-01T00:00:00.000Z",
        };

        state = applyThreadSnapshot(
            state,
            makeThreadSnapshot({
                thread: thr1,
                turns: [turn1, turn2],
                items: [item1, item2],
                diffComments: [comment1],
                queuedTurns: [initialQueued],
                permissionRules: [sessionRule],
                availableCommands: [threadCmd],
            }),
        );

        assert.equal(state.threadDetails.thr_1.queuedTurns.length, 1);
        assert.deepEqual(state.threadDetails.thr_1.permissionRules, [sessionRule]);
        assert.deepEqual(state.threadDetails.thr_1.availableCommands, [threadCmd]);

        // 1. turn.queued MUST append/upsert into detail.queuedTurns WITHOUT clobbering thread.runState or thread.lastTurnId
        const beforeQueue = state;
        const queuedTurn = makeTurn("turn_q1", "thr_1", {
            state: "queued",
            inputText: "Follow up after active turn",
        });
        state = applyEventEnvelope(state, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:00.000Z",
            threadId: "thr_1",
            event: { type: "turn.queued", turn: queuedTurn },
        });
        assert.equal(beforeQueue.threadDetails.thr_1.queuedTurns.length, 1);
        assert.equal(state.threadDetails.thr_1.queuedTurns.length, 2);
        assert.equal(state.threadDetails.thr_1.queuedTurns[1].id, "turn_q1");
        assert.equal(state.threads.thr_1.runState, "running");
        assert.equal(state.threads.thr_1.lastTurnId, "turn_active");

        // 2. turn.dequeued with reason="edited" updates queued turn inputText; reason="cancelled" removes it
        state = applyEventEnvelope(state, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:05.000Z",
            threadId: "thr_1",
            event: {
                type: "turn.dequeued",
                threadId: "thr_1",
                turnId: "turn_q1",
                reason: "edited",
                newInputText: "Edited follow up prompt",
            },
        });
        assert.equal(
            state.threadDetails.thr_1.queuedTurns.find((t) => t.id === "turn_q1")?.inputText,
            "Edited follow up prompt",
        );
        assert.equal(state.threads.thr_1.runState, "running");

        state = applyEventEnvelope(state, {
            seq: 13,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:06.000Z",
            threadId: "thr_1",
            event: {
                type: "turn.dequeued",
                threadId: "thr_1",
                turnId: "turn_q0",
                reason: "cancelled",
            },
        });
        assert.deepEqual(
            state.threadDetails.thr_1.queuedTurns.map((t) => t.id),
            ["turn_q1"],
        );

        // 3. thread.rolled_back removes turns & items live
        state = applyEventEnvelope(state, {
            seq: 14,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:10.000Z",
            threadId: "thr_1",
            event: {
                type: "thread.rolled_back",
                threadId: "thr_1",
                targetTurnId: "turn_active",
                removedTurnIds: ["turn_2"],
                removedItemIds: ["item_2"],
            },
        });
        assert.deepEqual(
            state.threadDetails.thr_1.turns.map((t) => t.id),
            ["turn_active"],
        );
        assert.deepEqual(
            state.threadDetails.thr_1.items.map((i) => i.id),
            ["item_1"],
        );
        assert.equal(state.threads.thr_1.lastTurnId, "turn_active");

        // 4. diff.updated replaces detail.diff live
        const diffFiles: DiffFileRecord[] = [
            {
                path: "src/Projection.ts",
                status: "modified",
                additions: 20,
                deletions: 3,
                patch: "@@ -1,3 +1,20 @@",
            },
        ];
        state = applyEventEnvelope(state, {
            seq: 15,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:12.000Z",
            threadId: "thr_1",
            event: { type: "diff.updated", threadId: "thr_1", files: diffFiles },
        });
        assert.deepEqual(state.threadDetails.thr_1.diff, diffFiles);

        // 5. diff.comment_resolved toggles resolved on matching comment
        state = applyEventEnvelope(state, {
            seq: 16,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:13.000Z",
            threadId: "thr_1",
            event: {
                type: "diff.comment_resolved",
                threadId: "thr_1",
                commentId: "dc_1",
                resolved: true,
            },
        });
        assert.equal(state.threadDetails.thr_1.diffComments[0].resolved, true);

        // 6. drivers.updated replaces state.drivers
        const updatedDrivers: DriverStatusEntry[] = [
            {
                config: {
                    id: "drv_claude",
                    name: "Claude",
                    driver: "claude",
                    enabled: true,
                },
                capabilities: {
                    streaming: true,
                    thinking: true,
                    resume: true,
                    steer: false,
                    followUp: true,
                    fork: true,
                    rollbackConversation: true,
                    approvalInterception: true,
                    mcpInjection: true,
                    disableBuiltinTools: false,
                    modelSelection: true,
                },
                available: true,
                version: "2.1.0",
            },
        ];
        state = applyEventEnvelope(state, {
            seq: 17,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:14.000Z",
            event: { type: "drivers.updated", drivers: updatedDrivers },
        });
        assert.equal(state.drivers.length, 1);
        assert.equal(state.drivers[0].config.id, "drv_claude");

        // 7. schedules.updated rebuilds state.schedules
        state = applyEventEnvelope(state, {
            seq: 18,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:15.000Z",
            event: { type: "schedules.updated", schedules: [schedule2] },
        });
        assert.deepEqual(Object.keys(state.schedules), ["sched_2"]);
        assert.equal(state.schedules.sched_2.name, "Weekly");

        // 8. permissions.updated updates thread profile/boundary/detail rules and project approvalRules
        const updatedSessionRule: PermissionRule = {
            ...sessionRule,
            id: "rule_sess_2",
            pattern: "pnpm build",
        };
        state = applyEventEnvelope(state, {
            seq: 19,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:16.000Z",
            threadId: "thr_1",
            event: {
                type: "permissions.updated",
                threadId: "thr_1",
                approvalProfile: "workspace-auto",
                boundary,
                rules: [updatedSessionRule],
            },
        });
        assert.equal(state.threads.thr_1.approvalProfile, "workspace-auto");
        assert.deepEqual(state.threads.thr_1.capabilityBoundary, boundary);
        assert.deepEqual(state.threadDetails.thr_1.permissionRules, [updatedSessionRule]);

        state = applyEventEnvelope(state, {
            seq: 20,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:17.000Z",
            projectId: "proj_1",
            event: {
                type: "permissions.updated",
                projectId: "proj_1",
                rules: [projectRule],
            },
        });
        assert.deepEqual(state.projects.proj_1.approvalRules, [projectRule]);

        // 9. favorites.updated replaces state.favoriteModels
        state = applyEventEnvelope(state, {
            seq: 21,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:18.000Z",
            event: { type: "favorites.updated", favoriteModels: [fav2] },
        });
        assert.deepEqual(state.favoriteModels, [fav2]);

        // 10. thread.deleted removes thread, threadDetails, pendingApprovals for that thread, and clears activeThreadId
        state = applyEventEnvelope(state, {
            seq: 22,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:20.000Z",
            threadId: "thr_1",
            event: { type: "thread.deleted", threadId: "thr_1" },
        });
        assert.equal(state.threads.thr_1, undefined);
        assert.equal(state.threadDetails.thr_1, undefined);
        assert.equal(state.pendingApprovals.appr_1, undefined);
        assert.equal(state.activeThreadId, undefined);
        // Unrelated thread & its approval remain intact
        assert.ok(state.threads.thr_2);
        assert.ok(state.pendingApprovals.appr_2);
    });

    it("sends Wave 2 commands and workspace HTTP endpoints cleanly", async () => {
        const sockets: FakeWebSocket[] = [];
        const httpCalls: Array<{
            url: string;
            method?: string;
            headers?: Record<string, string>;
            body?: string;
        }> = [];
        const mockFetch: FetchLike = async (input, init) => {
            httpCalls.push({
                url: input,
                method: init?.method,
                headers: init?.headers,
                body: init?.body,
            });
            if (input.includes("/api/threads/thr_1/files")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({ files: ["src/Client.ts", "src/Projection.ts"] }),
                    text: async () => "",
                };
            }
            if (input.includes("/api/threads/thr_1/file?")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        path: "src/Client.ts",
                        content: "export class HarnessClient {}",
                        truncated: false,
                    }),
                    text: async () => "",
                };
            }
            if (input.endsWith("/api/attachments")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        id: "att_1",
                        name: "screen.png",
                        mimeType: "image/png",
                        size: 12,
                        url: "/api/attachments/att_1",
                    }),
                    text: async () => "",
                };
            }
            if (input.endsWith("/api/threads/thr_1/exec")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({ stdout: "ok\n", stderr: "", exitCode: 0 }),
                    text: async () => "",
                };
            }
            return {
                ok: false,
                status: 404,
                statusText: "Not Found",
                json: async () => ({}),
                text: async () => "not found",
            };
        };

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            token: "tok_w2",
            fetch: mockFetch,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        client.connect();
        completeHandshake(sockets[0]);

        const cmdPromises = [
            client.updateThread({
                threadId: "thr_1",
                title: "Renamed",
                pinned: true,
                approvalProfile: "workspace-auto",
                reasoningEffort: "high",
            }),
            client.deleteThread("thr_1"),
            client.cancelQueuedTurn("thr_1", "turn_q1"),
            client.editQueuedTurn("thr_1", "turn_q2", "Updated text"),
            client.compactThread("thr_1"),
            client.refreshDiff("thr_1"),
            client.resolveDiffComment("thr_1", "dc_1", true),
            client.probeDrivers("drv_native"),
            client.probeDrivers(),
            client.toggleFavoriteModel("drv_native", "gpt-5"),
            client.upsertPermissionRule({
                scope: "session",
                threadId: "thr_1",
                toolName: "ds_bash_run",
                pattern: "pnpm test*",
                action: "allow",
            }),
            client.deletePermissionRule({ ruleId: "rule_1", projectId: "proj_1" }),
            client.resolveApproval("appr_1", "approve_rule", "safe", {
                rulePattern: "pnpm *",
                ruleLabel: "Allow pnpm",
            }),
            client.resolveApproval({
                approvalId: "appr_2",
                decision: "approve_project_rule",
                rulePattern: "git status",
                ruleLabel: "Allow git status",
            }),
            client.sendMessage({
                threadId: "thr_1",
                message: "Check image",
                approvalProfile: "supervised",
                reasoningEffort: "medium",
                attachments: [{ id: "att_1", name: "screen.png", mimeType: "image/png", size: 12 }],
            }),
            client.createThread({
                projectId: "proj_1",
                approvalProfile: "plan",
                reasoningEffort: "high",
            }),
            client.createProject({
                name: "Proj",
                target: { instance: "local", path: "/repo" },
                defaultApprovalProfile: "supervised",
                defaultReasoningEffort: "medium",
                worktreeBaseRef: "main",
            }),
            client.updateProject({
                projectId: "proj_1",
                defaultModel: "gpt-5",
                defaultApprovalProfile: "workspace-auto",
            }),
        ];

        const frames = sockets[0].sent.filter(
            (m): m is Extract<WsClientMessage, { type: "command" }> => m.type === "command",
        );
        assert.deepEqual(
            frames.map((f) => f.command.type),
            [
                "thread.update",
                "thread.delete",
                "thread.cancel_queued_turn",
                "thread.edit_queued_turn",
                "thread.compact",
                "diff.refresh",
                "diff.resolve_comment",
                "driver.probe",
                "driver.probe",
                "favorites.toggle",
                "permission.upsert_rule",
                "permission.delete_rule",
                "approval.resolve",
                "approval.resolve",
                "thread.send",
                "thread.create",
                "project.create",
                "project.update",
            ],
        );
        assert.deepEqual(frames[12].command, {
            type: "approval.resolve",
            approvalId: "appr_1",
            decision: "approve_rule",
            reason: "safe",
            rulePattern: "pnpm *",
            ruleLabel: "Allow pnpm",
        });
        assert.deepEqual(frames[13].command, {
            type: "approval.resolve",
            approvalId: "appr_2",
            decision: "approve_project_rule",
            rulePattern: "git status",
            ruleLabel: "Allow git status",
        });

        for (const frame of frames) {
            sockets[0].receiveServer({
                type: "command_ack",
                requestId: frame.requestId,
                result: { ok: true },
            });
        }
        await Promise.all(cmdPromises);

        // Workspace HTTP helpers
        const filesRes = await client.listWorkspaceFiles("thr_1", "Client", 20);
        assert.deepEqual(filesRes.files, ["src/Client.ts", "src/Projection.ts"]);
        assert.equal(
            httpCalls[0].url,
            "http://127.0.0.1:4310/api/threads/thr_1/files?q=Client&limit=20",
        );
        assert.equal(httpCalls[0].method, "GET");

        const fileRes = await client.readWorkspaceFile("thr_1", "src/Client.ts");
        assert.equal(fileRes.content, "export class HarnessClient {}");
        assert.equal(
            httpCalls[1].url,
            "http://127.0.0.1:4310/api/threads/thr_1/file?path=src%2FClient.ts",
        );

        const attRes = await client.uploadAttachment({
            name: "screen.png",
            mimeType: "image/png",
            dataBase64: "iVBORw0KGgo=",
        });
        assert.equal(attRes.id, "att_1");
        assert.equal(httpCalls[2].method, "POST");
        assert.equal(httpCalls[2].headers?.["content-type"], "application/json");
        assert.deepEqual(JSON.parse(httpCalls[2].body ?? "{}"), {
            name: "screen.png",
            mimeType: "image/png",
            dataBase64: "iVBORw0KGgo=",
        });

        const execRes = await client.runTerminalCommand("thr_1", "pnpm test");
        assert.deepEqual(execRes, { stdout: "ok\n", stderr: "", exitCode: 0 });
        assert.equal(httpCalls[3].url, "http://127.0.0.1:4310/api/threads/thr_1/exec");
        assert.equal(httpCalls[3].method, "POST");
        assert.deepEqual(JSON.parse(httpCalls[3].body ?? "{}"), { command: "pnpm test" });

        client.disconnect();
    });

    it("projects thread.commands_updated, instances.updated, thread.usage_updated, queued->started turn transition, and getTurnState", () => {
        let state = createInitialHarnessClientState();
        state = applyShellSnapshot(state, makeShellSnapshot({ seq: 10 }));
        state = setActiveThread(state, "thr_1");
        state = applyThreadSnapshot(state, makeThreadSnapshot({ seq: 10 }));

        const commands: SlashCommandDescriptor[] = [
            {
                name: "review",
                description: "Review git changes",
                source: "skill",
                scope: "repo",
                skillPath: ".agents/skills/review/SKILL.md",
            },
        ];

        state = applyEventEnvelope(state, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:00.000Z",
            threadId: "thr_1",
            event: {
                type: "thread.commands_updated",
                threadId: "thr_1",
                commands,
            },
        });
        assert.deepEqual(state.threadDetails.thr_1.availableCommands, commands);

        state = applyEventEnvelope(state, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:01.000Z",
            event: {
                type: "instances.updated",
                instances: [
                    {
                        name: "local",
                        ready: true,
                        kind: "local",
                        homeDirectory: "/home/dev",
                        remoteAllowed: true,
                    },
                    {
                        name: "gpu-box",
                        ready: false,
                        kind: "ssh",
                        homeDirectory: "/root",
                        remoteAllowed: false,
                    },
                ],
                controlConnected: false,
            },
        });
        assert.equal(state.controlConnected, false);
        assert.equal(state.instances.length, 2);
        assert.equal(state.instances[0].homeDirectory, "/home/dev");
        assert.equal(state.instances[0].remoteAllowed, true);
        assert.equal(state.instances[1].name, "gpu-box");

        state = applyEventEnvelope(state, {
            seq: 13,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:02.000Z",
            threadId: "thr_1",
            event: {
                type: "thread.usage_updated",
                threadId: "thr_1",
                contextWindow: 200_000,
                totalTokens: 12_500,
                latestInputTokens: 10_000,
                latestCachedTokens: 4_000,
                latestOutputTokens: 2_500,
            },
        });
        assert.equal(state.threads.thr_1.contextWindow, 200_000);
        assert.equal(state.threads.thr_1.totalTokens, 12_500);
        assert.equal(state.threads.thr_1.latestInputTokens, 10_000);
        assert.equal(state.threads.thr_1.latestCachedTokens, 4_000);
        assert.equal(state.threads.thr_1.latestOutputTokens, 2_500);

        // Regression test: turn.queued -> turn.started atomically moves turn out of queuedTurns into turns
        const queuedTurn = makeTurn("turn_q", "thr_1", {
            state: "queued",
            inputText: "Queued msg",
        });
        state = applyEventEnvelope(state, {
            seq: 14,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:03.000Z",
            threadId: "thr_1",
            event: { type: "turn.queued", turn: queuedTurn },
        });
        assert.equal(state.threadDetails.thr_1.queuedTurns.length, 1);
        assert.equal(state.threadDetails.thr_1.turns.length, 0);
        assert.equal(getTurnState(state.threadDetails.thr_1, "turn_q"), "queued");
        assert.equal(getTurnState(state.threadDetails.thr_1, "missing_turn"), undefined);
        assert.equal(getTurnState(undefined, "turn_q"), undefined);

        const startedTurn = makeTurn("turn_q", "thr_1", {
            state: "running",
            inputText: "Queued msg",
        });
        state = applyEventEnvelope(state, {
            seq: 15,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:01:04.000Z",
            threadId: "thr_1",
            event: { type: "turn.started", turn: startedTurn },
        });
        assert.equal(state.threadDetails.thr_1.queuedTurns.length, 0);
        assert.equal(state.threadDetails.thr_1.turns.length, 1);
        assert.equal(state.threadDetails.thr_1.turns[0].state, "running");
        assert.equal(getTurnState(state.threadDetails.thr_1, "turn_q"), "running");
    });

    it("guards against stale-snapshot overwrite race in applyThreadSnapshot and applyShellSnapshot", () => {
        let state = createInitialHarnessClientState();
        state = applyShellSnapshot(state, makeShellSnapshot({ seq: 10 }));
        state = setActiveThread(state, "thr_1");
        state = applyThreadSnapshot(
            state,
            makeThreadSnapshot({
                seq: 10,
                turns: [makeTurn("turn_1", "thr_1", { state: "running" })],
            }),
        );

        // Live events advance shellSeq and detail.seq to 12
        state = applyEventEnvelope(state, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:02:00.000Z",
            threadId: "thr_1",
            event: {
                type: "item.appended",
                item: {
                    kind: "assistant_message",
                    id: "item_new",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    seq: 11,
                    text: "Fresh live text",
                    createdAt: "2026-01-01T00:02:00.000Z",
                },
            },
        });
        state = applyEventEnvelope(state, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:02:01.000Z",
            threadId: "thr_1",
            event: {
                type: "turn.completed",
                turn: makeTurn("turn_1", "thr_1", { state: "completed" }),
            },
        });
        assert.equal(state.shellSeq, 12);
        assert.equal(state.threadDetails.thr_1.seq, 12);
        assert.equal(state.threadDetails.thr_1.items.length, 1);

        // Stale thread snapshot (seq 10 < 12) must NOT overwrite newer turns/items or regress seq
        const afterStaleThread = applyThreadSnapshot(
            state,
            makeThreadSnapshot({
                seq: 10,
                turns: [makeTurn("turn_1", "thr_1", { state: "running" })],
                items: [],
            }),
        );
        assert.equal(afterStaleThread.threadDetails.thr_1.seq, 12);
        assert.equal(afterStaleThread.threadDetails.thr_1.turns[0].state, "completed");
        assert.equal(afterStaleThread.threadDetails.thr_1.items.length, 1);
        assert.equal(afterStaleThread.threads.thr_1.runState, "completed");

        // Stale shell snapshot (seq 10 < 12) must NOT regress shellSeq or overwrite newer thread state
        const afterStaleShell = applyShellSnapshot(
            afterStaleThread,
            makeShellSnapshot({
                seq: 10,
                threads: [makeThread("thr_1", { runState: "running" })],
            }),
        );
        assert.equal(afterStaleShell.shellSeq, 12);
        assert.equal(afterStaleShell.threads.thr_1.runState, "completed");

        // When needsResync is true, snapshots ARE applied authoritatively
        const resyncState = markNeedsResync(afterStaleShell);
        const afterResyncShell = applyShellSnapshot(
            resyncState,
            makeShellSnapshot({ seq: 8, threads: [makeThread("thr_1", { runState: "idle" })] }),
        );
        assert.equal(afterResyncShell.shellSeq, 8);
        assert.equal(afterResyncShell.needsResync, false);
        assert.equal(afterResyncShell.threads.thr_1.runState, "idle");

        // When eventLogId rotates, snapshots ARE applied authoritatively
        const afterRotatedThread = applyThreadSnapshot(
            afterStaleThread,
            makeThreadSnapshot({
                eventLogId: "log_v2",
                seq: 2,
                turns: [],
                items: [],
            }),
        );
        assert.equal(afterRotatedThread.threadDetails.thr_1.eventLogId, "log_v2");
        assert.equal(afterRotatedThread.threadDetails.thr_1.seq, 2);
        assert.equal(afterRotatedThread.needsResync, true);
    });

    it("sends Wave 1A commands and HTTP helpers cleanly", async () => {
        const sockets: FakeWebSocket[] = [];
        const httpCalls: Array<{ url: string; method?: string }> = [];
        const mockFetch: FetchLike = async (input, init) => {
            httpCalls.push({ url: input, method: init?.method });
            if (input.includes("/api/fs/dirs")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        instance: "local",
                        path: "/workspace",
                        parentPath: "/",
                        homePath: "/home/dev",
                        entries: [{ name: "repo", path: "/workspace/repo", kind: "directory" }],
                        exists: true,
                    }),
                    text: async () => "",
                };
            }
            if (input.endsWith("/api/threads/thr_1/vcs")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        isGitRepo: true,
                        currentBranch: "main",
                        branches: [{ name: "main", current: true }],
                    }),
                    text: async () => "",
                };
            }
            if (input.includes("/api/threads/thr_1/diff")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        files: [
                            {
                                path: "src/index.ts",
                                status: "modified",
                                additions: 2,
                                deletions: 1,
                                patch: "@@ -1 +1,2 @@",
                            },
                        ],
                    }),
                    text: async () => "",
                };
            }
            return {
                ok: false,
                status: 404,
                statusText: "Not Found",
                json: async () => ({}),
                text: async () => "not found",
            };
        };

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            token: "tok_w1a",
            fetch: mockFetch,
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        client.connect();
        completeHandshake(sockets[0]);

        const cmdPromises = [
            client.refreshDriverUsage("drv_codex"),
            client.refreshDriverModels("drv_claude"),
            client.openScratchProject("local"),
            client.initGitProject({ name: "my-repo", instance: "local", parentDir: "/workspace" }),
            client.cloneGitProject({
                url: "https://example.com/repo.git",
                instance: "local",
                parentDir: "/workspace",
                name: "cloned-repo",
            }),
            client.moveThreadProject("thr_1", "proj_2"),
            client.forkThread("thr_1", "Forked"),
            client.clearThread("thr_1"),
            client.switchBranch("thr_1", "feat/x", { create: true, baseRef: "main" }),
        ];

        const frames = sockets[0].sent.filter(
            (m): m is Extract<WsClientMessage, { type: "command" }> => m.type === "command",
        );
        assert.deepEqual(
            frames.map((f) => f.command),
            [
                { type: "driver.refresh_usage", driverInstanceId: "drv_codex" },
                { type: "driver.refresh_models", driverInstanceId: "drv_claude" },
                { type: "project.open_scratch", instance: "local" },
                {
                    type: "project.init_git",
                    name: "my-repo",
                    instance: "local",
                    parentDir: "/workspace",
                },
                {
                    type: "project.clone_git",
                    url: "https://example.com/repo.git",
                    instance: "local",
                    parentDir: "/workspace",
                    name: "cloned-repo",
                },
                { type: "thread.move_project", threadId: "thr_1", projectId: "proj_2" },
                { type: "thread.fork", threadId: "thr_1", title: "Forked" },
                { type: "thread.clear", threadId: "thr_1" },
                {
                    type: "vcs.switch_branch",
                    threadId: "thr_1",
                    branch: "feat/x",
                    create: true,
                    baseRef: "main",
                },
            ],
        );

        for (const frame of frames) {
            sockets[0].receiveServer({
                type: "command_ack",
                requestId: frame.requestId,
                result: { ok: true },
            });
        }
        await Promise.all(cmdPromises);

        const dirRes = await client.browseDirectory({
            instance: "local",
            path: "/workspace",
            includeHidden: true,
        });
        assert.equal(dirRes.exists, true);
        assert.equal(dirRes.entries.length, 1);
        assert.equal(
            httpCalls[0].url,
            "http://127.0.0.1:4310/api/fs/dirs?instance=local&path=%2Fworkspace&includeHidden=true",
        );

        const vcsRes = await client.getVcsStatus("thr_1");
        assert.equal(vcsRes.isGitRepo, true);
        assert.equal(vcsRes.currentBranch, "main");
        assert.equal(httpCalls[1].url, "http://127.0.0.1:4310/api/threads/thr_1/vcs");

        const diffRes = await client.getThreadDiff("thr_1", "origin/main");
        assert.equal(diffRes.files.length, 1);
        assert.equal(
            httpCalls[2].url,
            "http://127.0.0.1:4310/api/threads/thr_1/diff?baseRef=origin%2Fmain",
        );

        client.disconnect();
    });

    it("DevShellTransport dispatches snapshot before catch-up event_delta for subscribeShell and subscribeThread", async () => {
        class PairedWebSocketChannel extends ChannelBase {
            #peer?: FakeBinaryWebSocket;

            attachPeer(peer: FakeBinaryWebSocket): void {
                this.#peer = peer;
            }

            deliver(data: Uint8Array): void {
                this.emitData(data);
            }

            async write(data: Uint8Array): Promise<void> {
                if (this.closed) {
                    throw new Error("Server channel closed");
                }
                const copy = Uint8Array.from(data);
                queueMicrotask(() => {
                    this.#peer?.receiveBinary(copy);
                });
            }

            close(error?: Error): void {
                this.finish(error);
                this.#peer?.closeFromServer();
            }
        }

        class FakeBinaryWebSocket implements WebSocketClientLike {
            binaryType = "arraybuffer";
            readyState = 0;
            readonly #serverChannel: PairedWebSocketChannel;
            readonly #openListeners = new Set<() => void>();
            readonly #errorListeners = new Set<(event: unknown) => void>();
            readonly #closeListeners = new Set<
                (event: { code?: number; reason?: string }) => void
            >();
            readonly #messageListeners = new Set<(event: { data: unknown }) => void>();

            constructor(serverChannel: PairedWebSocketChannel) {
                this.#serverChannel = serverChannel;
                this.#serverChannel.attachPeer(this);
                queueMicrotask(() => {
                    if (this.readyState === 0) {
                        this.readyState = 1;
                        for (const listener of [...this.#openListeners]) {
                            listener();
                        }
                    }
                });
            }

            send(data: ArrayBufferView | ArrayBuffer): void {
                const bytes =
                    data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                const copy = Uint8Array.from(bytes);
                queueMicrotask(() => {
                    this.#serverChannel.deliver(copy);
                });
            }

            receiveBinary(bytes: Uint8Array): void {
                if (this.readyState !== 1) return;
                const copy = Uint8Array.from(bytes);
                for (const listener of [...this.#messageListeners]) {
                    listener({ data: copy.buffer });
                }
            }

            close(code = 1000, reason = ""): void {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.#serverChannel.close();
                for (const listener of [...this.#closeListeners]) {
                    listener({ code, reason });
                }
            }

            closeFromServer(): void {
                if (this.readyState === 3) return;
                this.readyState = 3;
                for (const listener of [...this.#closeListeners]) {
                    listener({ code: 1000, reason: "" });
                }
            }

            addEventListener(type: "open", listener: () => void): void;
            addEventListener(type: "error", listener: (event: unknown) => void): void;
            addEventListener(
                type: "close",
                listener: (event: { code?: number; reason?: string }) => void,
            ): void;
            addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
            addEventListener(type: string, listener: (...args: never[]) => void): void {
                if (type === "open") this.#openListeners.add(listener as () => void);
                else if (type === "error")
                    this.#errorListeners.add(listener as (event: unknown) => void);
                else if (type === "close")
                    this.#closeListeners.add(
                        listener as (event: { code?: number; reason?: string }) => void,
                    );
                else if (type === "message")
                    this.#messageListeners.add(listener as (event: { data: unknown }) => void);
            }

            removeEventListener(type: "open", listener: () => void): void;
            removeEventListener(type: "error", listener: (event: unknown) => void): void;
            removeEventListener(
                type: "close",
                listener: (event: { code?: number; reason?: string }) => void,
            ): void;
            removeEventListener(
                type: "message",
                listener: (event: { data: unknown }) => void,
            ): void;
            removeEventListener(type: string, listener: (...args: never[]) => void): void {
                if (type === "open") this.#openListeners.delete(listener as () => void);
                else if (type === "error")
                    this.#errorListeners.delete(listener as (event: unknown) => void);
                else if (type === "close")
                    this.#closeListeners.delete(
                        listener as (event: { code?: number; reason?: string }) => void,
                    );
                else if (type === "message")
                    this.#messageListeners.delete(listener as (event: { data: unknown }) => void);
            }
        }

        const serverEndpoint = new Endpoint({ host: HARNESS_RPC_SERVER_HOST });
        const serverPort = serverEndpoint.bind(HARNESS_RPC_PORT);
        const serverRpc = new Rpc(serverPort);
        serverRpc.handle("hello", async () => ({
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
            eventLogId: "log_v1",
            latestSeq: 12,
        }));
        serverRpc.handle("subscribeShell", async () => ({
            snapshot: makeShellSnapshot({ seq: 10 }),
            events: [
                {
                    seq: 10,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:00:10.000Z",
                    event: {
                        type: "instances.updated",
                        instances: [{ name: "stale", ready: false }],
                        controlConnected: false,
                    },
                },
                {
                    seq: 11,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:00:11.000Z",
                    event: {
                        type: "instances.updated",
                        instances: [{ name: "local", ready: true, kind: "local" }],
                        controlConnected: true,
                    },
                },
            ] satisfies StoredEventEnvelope[],
        }));
        serverRpc.handle("subscribeThread", async () => ({
            snapshot: makeThreadSnapshot({ seq: 10 }),
            events: [
                {
                    seq: 9,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:00:09.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "thread.commands_updated",
                        threadId: "thr_1",
                        commands: [],
                    },
                },
                {
                    seq: 12,
                    eventLogId: "log_v1",
                    timestamp: "2026-01-01T00:00:12.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "thread.commands_updated",
                        threadId: "thr_1",
                        commands: [
                            {
                                name: "compact",
                                description: "Compact thread",
                                source: "harness",
                                scope: "harness",
                            },
                        ],
                    },
                },
            ] satisfies StoredEventEnvelope[],
        }));

        const received: WsServerMessage[] = [];
        const transport = new DevShellTransport({
            url: "ws://127.0.0.1:4310/rpc",
            getActiveThreadSubscription: () => ({ threadId: "thr_1" }),
            webSocketFactory: () => {
                const serverChannel = new PairedWebSocketChannel();
                void serverEndpoint.accept(serverChannel);
                return new FakeBinaryWebSocket(serverChannel);
            },
            onMessage: (msg) => {
                received.push(msg);
            },
        });

        try {
            transport.connect();
            for (let i = 0; i < 40 && received.length < 5; i += 1) {
                await sleep(10);
            }

            const shellSnapIdx = received.findIndex((m) => m.type === "shell_snapshot");
            const shellDeltaIdx = received.findIndex(
                (m) => m.type === "event_delta" && m.events.some((e) => e.seq === 11),
            );
            const threadSnapIdx = received.findIndex((m) => m.type === "thread_snapshot");
            const threadDeltaIdx = received.findIndex(
                (m) => m.type === "event_delta" && m.events.some((e) => e.seq === 12),
            );

            assert.ok(shellSnapIdx >= 0 && shellDeltaIdx > shellSnapIdx);
            assert.ok(threadSnapIdx >= 0 && threadDeltaIdx > threadSnapIdx);

            // Events with seq <= snapshot.seq must be filtered out
            const shellDelta = received[shellDeltaIdx];
            assert.equal(shellDelta.type, "event_delta");
            assert.deepEqual(
                shellDelta.events.map((e) => e.seq),
                [11],
            );

            const threadDelta = received[threadDeltaIdx];
            assert.equal(threadDelta.type, "event_delta");
            assert.deepEqual(
                threadDelta.events.map((e) => e.seq),
                [12],
            );
        } finally {
            transport.disconnect();
            serverRpc.close();
            serverEndpoint.close();
        }
    });

    it("Iter-C1: cascades project.deleted, aborts terminated active threads, updates turn.completed tokens, handles diff comment edit/delete, guards pre-snapshot seq, & cancels stale refreshMemories", async () => {
        const sockets: FakeWebSocket[] = [];
        let fetchCount = 0;
        let resolveFirstFetch!: () => void;
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            token: "tok-c1",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
            fetch: async () => {
                fetchCount += 1;
                const callNum = fetchCount;
                if (callNum === 1) {
                    await new Promise<void>((r) => {
                        resolveFirstFetch = r;
                    });
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            memories: [
                                {
                                    id: "mem_stale",
                                    scope: "global",
                                    key: "stale",
                                    title: "Stale",
                                    content: "old",
                                    tags: [],
                                    createdAt: "2026-01-01T00:00:00.000Z",
                                    updatedAt: "2026-01-01T00:00:00.000Z",
                                },
                            ],
                        }),
                    } as unknown as Response;
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        memories: [
                            {
                                id: "mem_fresh",
                                scope: "global",
                                key: "fresh",
                                title: "Fresh",
                                content: "new",
                                tags: [],
                                createdAt: "2026-01-01T00:00:00.000Z",
                                updatedAt: "2026-01-01T00:00:00.000Z",
                            },
                        ],
                    }),
                } as unknown as Response;
            },
        });

        assert.equal(
            client.deriveTerminalUrl("thr_1"),
            "ws://127.0.0.1:4310/terminal?token=tok-c1&threadId=thr_1",
        );

        client.connect();
        completeHandshake(sockets[0], "log_c1", 5);

        // Pre-snapshot event_delta MUST NOT advance shellSeq before shell_snapshot arrives
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 99,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:05.000Z",
                    event: {
                        type: "instances.updated",
                        instances: [],
                        controlConnected: false,
                    },
                },
            ],
        });
        assert.equal(client.getSnapshot().shellHydrated, false);
        assert.equal(client.getSnapshot().shellSeq, 0);

        sockets[0].receiveServer({
            type: "shell_snapshot",
            snapshot: makeShellSnapshot({
                eventLogId: "log_c1",
                seq: 10,
                threads: [makeThread("thr_1", { projectId: "proj_1", runState: "running" })],
                pendingApprovals: [
                    {
                        id: "apr_1",
                        threadId: "thr_1",
                        threadPath: "/aaaa1111/main",
                        source: "bridge",
                        toolName: "ds_bash_run",
                        summary: "Run ls",
                        status: "pending",
                        createdAt: "2026-01-01T00:00:00.000Z",
                    },
                ],
                schedules: [
                    {
                        id: "sched_1",
                        projectId: "proj_1",
                        name: "Daily",
                        cronExpr: "0 9 * * *",
                        prompt: "check",
                        enabled: true,
                        createdAt: "2026-01-01T00:00:00.000Z",
                    },
                ],
            }),
        });
        client.selectThread("thr_1");
        sockets[0].receiveServer({
            type: "thread_snapshot",
            snapshot: makeThreadSnapshot({
                eventLogId: "log_c1",
                seq: 10,
                thread: makeThread("thr_1", { projectId: "proj_1", runState: "running" }),
                queuedTurns: [
                    {
                        id: "q_1",
                        threadId: "thr_1",
                        state: "queued",
                        inputText: "queued",
                        mode: "followUp",
                        startedAt: "2026-01-01T00:00:00.000Z",
                    },
                ],
                diffComments: [
                    {
                        id: "c_1",
                        threadId: "thr_1",
                        filePath: "a.ts",
                        line: 1,
                        body: "v1",
                        resolved: false,
                        createdAt: "2026-01-01T00:00:00.000Z",
                    },
                ],
            }),
        });

        // diff.comment_updated & diff.comment_deleted
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 11,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:11.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "diff.comment_updated",
                        threadId: "thr_1",
                        commentId: "c_1",
                        body: "v2",
                    },
                },
            ],
        });
        assert.equal(client.getSnapshot().threadDetails.thr_1?.diffComments[0]?.body, "v2");

        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 12,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:12.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "diff.comment_deleted",
                        threadId: "thr_1",
                        commentId: "c_1",
                    },
                },
            ],
        });
        assert.equal(client.getSnapshot().threadDetails.thr_1?.diffComments.length, 0);

        // turn.completed updates totalTokens & latest*Tokens
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 13,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:13.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "turn.completed",
                        turn: {
                            id: "turn_1",
                            threadId: "thr_1",
                            state: "completed",
                            inputText: "hi",
                            mode: "followUp",
                            tokenUsage: { inputTokens: 200, outputTokens: 50, cachedTokens: 40 },
                            startedAt: "2026-01-01T00:00:01.000Z",
                            finishedAt: "2026-01-01T00:00:13.000Z",
                        },
                    },
                },
            ],
        });
        assert.equal(client.getSnapshot().threads.thr_1?.totalTokens, 250);
        assert.equal(client.getSnapshot().threads.thr_1?.latestInputTokens, 200);

        // thread.terminated transitions active runState -> aborted & clears queuedTurns
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 14,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:14.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "turn.started",
                        turn: {
                            id: "turn_2",
                            threadId: "thr_1",
                            state: "running",
                            inputText: "work",
                            mode: "followUp",
                            startedAt: "2026-01-01T00:00:14.000Z",
                        },
                    },
                },
                {
                    seq: 15,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:15.000Z",
                    threadId: "thr_1",
                    event: {
                        type: "thread.terminated",
                        threadId: "thr_1",
                        path: "/aaaa1111/main",
                    },
                },
            ],
        });
        assert.equal(client.getSnapshot().threads.thr_1?.runState, "aborted");
        assert.equal(client.getSnapshot().threadDetails.thr_1?.queuedTurns.length, 0);

        // project.deleted cascades across threads, details, activeThreadId, sessions, approvals, schedules
        sockets[0].receiveServer({
            type: "event_delta",
            events: [
                {
                    seq: 16,
                    eventLogId: "log_c1",
                    timestamp: "2026-01-01T00:00:16.000Z",
                    projectId: "proj_1",
                    event: {
                        type: "project.deleted",
                        projectId: "proj_1",
                    },
                },
            ],
        });
        assert.equal(Object.keys(client.getSnapshot().projects).length, 0);
        assert.equal(client.getSnapshot().threads.thr_1, undefined);
        assert.equal(client.getSnapshot().threadDetails.thr_1, undefined);
        assert.equal(client.getSnapshot().activeThreadId, undefined);
        assert.equal(Object.keys(client.getSnapshot().sessions).length, 0);
        assert.equal(Object.keys(client.getSnapshot().pendingApprovals).length, 0);
        assert.equal(Object.keys(client.getSnapshot().schedules).length, 0);

        // refreshMemories cancellation race: stale first call MUST NOT overwrite newer second call
        const pSlow = client.refreshMemories();
        const pFast = client.refreshMemories();
        await pFast;
        assert.deepEqual(Object.keys(client.getSnapshot().memories), ["mem_fresh"]);
        resolveFirstFetch();
        await pSlow;
        assert.deepEqual(Object.keys(client.getSnapshot().memories), ["mem_fresh"]);

        // resync() sets needsResync = true
        client.resync();
        assert.equal(client.getSnapshot().needsResync, true);

        client.disconnect();
    });

    it("Wave 2B: hydrates globalSettings, bots, botAdapters, toolSurfaceStats, and handles settings/bots events", () => {
        const initial = createInitialHarnessClientState();
        assert.deepEqual(initial.globalSettings, DEFAULT_GLOBAL_SETTINGS);
        assert.deepEqual(initial.bots, []);
        assert.deepEqual(initial.botAdapters, []);

        const adapter: BotAdapterDescriptor = {
            kind: "telegram",
            label: "Telegram",
            description: "Telegram Bot API adapter",
            implemented: true,
            supportsInbound: true,
            supportsOutbound: true,
            supportsApprovals: true,
            configFields: [{ key: "botToken", label: "Bot Token", secret: true, required: true }],
        };
        const botEntry: BotStatusEntry = {
            config: {
                id: "bot_1",
                name: "Ops Telegram",
                kind: "telegram",
                enabled: true,
                defaultProjectId: "proj_1",
                eventSubscriptions: ["turn.completed", "approval.requested"],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
            status: "running",
            connected: true,
            messagesIn: 3,
            messagesOut: 5,
        };

        // Defensive merge over partial globalSettings in shell snapshot
        const partialSettings = {
            defaultWorktree: true,
            chatWidth: "wide",
            updatedAt: "2026-01-02T00:00:00.000Z",
        } as unknown as GlobalSettings;

        const afterShell = applyShellSnapshot(
            initial,
            makeShellSnapshot({
                seq: 20,
                globalSettings: partialSettings,
                bots: [botEntry],
                botAdapters: [adapter],
            }),
        );
        assert.deepEqual(afterShell.globalSettings, {
            ...DEFAULT_GLOBAL_SETTINGS,
            defaultWorktree: true,
            chatWidth: "wide",
            updatedAt: "2026-01-02T00:00:00.000Z",
        });
        assert.deepEqual(afterShell.bots, [botEntry]);
        assert.deepEqual(afterShell.botAdapters, [adapter]);

        // Shell snapshot omitting optional settings/bots/botAdapters falls back to defaults
        const afterFallbackShell = applyShellSnapshot(initial, makeShellSnapshot({ seq: 5 }));
        assert.deepEqual(afterFallbackShell.globalSettings, DEFAULT_GLOBAL_SETTINGS);
        assert.deepEqual(afterFallbackShell.bots, []);
        assert.deepEqual(afterFallbackShell.botAdapters, []);

        // settings.updated event updates globalSettings
        const updatedSettings: GlobalSettings = {
            ...DEFAULT_GLOBAL_SETTINGS,
            toolDiscoveryMode: "eager",
            diffLayout: "split",
            autoCompactThresholdPct: 85,
            updatedAt: "2026-01-03T00:00:00.000Z",
        };
        const afterSettingsEvent = applyEventEnvelope(afterShell, {
            seq: 21,
            eventLogId: "log_v1",
            timestamp: "2026-01-03T00:00:00.000Z",
            event: {
                type: "settings.updated",
                settings: updatedSettings,
            },
        });
        assert.deepEqual(afterSettingsEvent.globalSettings, updatedSettings);
        assert.equal(afterSettingsEvent.shellSeq, 21);

        // bots.updated event updates bots
        const stoppedBot: BotStatusEntry = {
            ...botEntry,
            config: { ...botEntry.config, enabled: false },
            status: "stopped",
            connected: false,
        };
        const afterBotsEvent = applyEventEnvelope(afterSettingsEvent, {
            seq: 22,
            eventLogId: "log_v1",
            timestamp: "2026-01-03T00:01:00.000Z",
            event: {
                type: "bots.updated",
                bots: [stoppedBot],
            },
        });
        assert.deepEqual(afterBotsEvent.bots, [stoppedBot]);
        assert.equal(afterBotsEvent.shellSeq, 22);

        // applyThreadSnapshot hydrates toolSurfaceStats
        const toolSurfaceStats: ThreadToolSurfaceStats = {
            directCount: 6,
            searchableCount: 24,
            exposureMode: "deferred",
            devshellEnabled: true,
        };
        const afterThread = applyThreadSnapshot(
            afterBotsEvent,
            makeThreadSnapshot({
                seq: 22,
                toolSurfaceStats,
            }),
        );
        assert.deepEqual(afterThread.threadDetails.thr_1?.toolSurfaceStats, toolSurfaceStats);

        const afterThreadWithoutStats = applyThreadSnapshot(
            afterBotsEvent,
            makeThreadSnapshot({
                seq: 23,
                thread: makeThread("thr_2"),
            }),
        );
        assert.equal(afterThreadWithoutStats.threadDetails.thr_2?.toolSurfaceStats, undefined);
    });

    it("Wave 2B: sends exact command payloads for settings, bot, and attachedEnvironments helpers", async () => {
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            token: "tok_w2b",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });

        client.connect();
        completeHandshake(sockets[0]);

        const botInput = {
            name: "Webhook Relay",
            kind: "webhook" as const,
            enabled: true,
            defaultProjectId: "proj_1",
            outboundUrl: "https://hooks.example.test/harness",
            eventSubscriptions: ["turn.completed" as const, "turn.failed" as const],
        };

        const cmdPromises = [
            client.updateGlobalSettings({
                toolDiscoveryMode: "eager",
                strictKeepWebSearch: false,
                diffLayout: "split",
            }),
            client.resetGlobalSettings(),
            client.upsertBot(botInput),
            client.deleteBot("bot_1"),
            client.setBotEnabled("bot_1", false),
            client.testBot("bot_1"),
            client.createProject({
                name: "Multi-env Project",
                target: { instance: "local", path: "/workspace" },
                attachedEnvironments: [{ instance: "gpu-box", workspace: "/srv/ml", label: "GPU" }],
            }),
            client.updateProject({
                projectId: "proj_1",
                attachedEnvironments: [
                    { instance: "staging", workspace: "/opt/app", label: "Staging" },
                ],
            }),
        ];

        const frames = sockets[0].sent.filter(
            (m): m is Extract<WsClientMessage, { type: "command" }> => m.type === "command",
        );
        assert.deepEqual(
            frames.map((f) => f.command),
            [
                {
                    type: "settings.update",
                    patch: {
                        toolDiscoveryMode: "eager",
                        strictKeepWebSearch: false,
                        diffLayout: "split",
                    },
                },
                { type: "settings.reset" },
                { type: "bot.upsert", bot: botInput },
                { type: "bot.delete", botId: "bot_1" },
                { type: "bot.set_enabled", botId: "bot_1", enabled: false },
                { type: "bot.test", botId: "bot_1" },
                {
                    type: "project.create",
                    name: "Multi-env Project",
                    target: { instance: "local", path: "/workspace" },
                    attachedEnvironments: [
                        { instance: "gpu-box", workspace: "/srv/ml", label: "GPU" },
                    ],
                },
                {
                    type: "project.update",
                    projectId: "proj_1",
                    attachedEnvironments: [
                        { instance: "staging", workspace: "/opt/app", label: "Staging" },
                    ],
                },
            ],
        );

        for (const frame of frames) {
            sockets[0].receiveServer({
                type: "command_ack",
                requestId: frame.requestId,
                result: { ok: true },
            });
        }
        await Promise.all(cmdPromises);

        client.disconnect();
    });

    it("Wave A: supports getThreadDiff ignoreWhitespace options and VCS mutation HTTP endpoints", async () => {
        const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
        const fetchMock: FetchLike = async (url, init) => {
            calls.push({
                url,
                method: init?.method,
                body: init?.body !== undefined ? JSON.parse(init.body) : undefined,
            });
            if (url.includes("/diff")) {
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => ({
                        files: [
                            {
                                path: "src/index.ts",
                                status: "modified",
                                additions: 2,
                                deletions: 1,
                                patch: "@@ -1 +1,2 @@",
                            },
                        ],
                    }),
                    text: async () => "",
                };
            }
            if (url.endsWith("/vcs/commit")) {
                const res: VcsMutationResult = {
                    ok: true,
                    summary: "Committed changes",
                    commitHash: "abc1234",
                };
                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    json: async () => res,
                    text: async () => "",
                };
            }
            const res: VcsMutationResult = {
                ok: true,
                summary: "Updated working tree",
            };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                json: async () => res,
                text: async () => "",
            };
        };

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            token: "tok_wa",
            fetch: fetchMock,
        });

        const diffIgnoreWs = await client.getThreadDiff("thr_1", { ignoreWhitespace: true });
        assert.equal(diffIgnoreWs.files.length, 1);

        await client.getThreadDiff("thr_1", {
            baseRef: "origin/main",
            ignoreWhitespace: true,
        });
        await client.getThreadDiff("thr_1", { ignoreWhitespace: false });

        const stageSelected = await client.stageThreadChanges("thr/1", ["src/a.ts", "src/b.ts"]);
        assert.deepEqual(stageSelected, { ok: true, summary: "Updated working tree" });
        await client.stageThreadChanges("thr_1");

        const unstageSelected = await client.unstageThreadChanges("thr_1", ["src/a.ts"]);
        assert.deepEqual(unstageSelected, { ok: true, summary: "Updated working tree" });
        await client.unstageThreadChanges("thr_1");

        const discardSelected = await client.discardThreadChanges("thr_1", ["src/a.ts"]);
        assert.deepEqual(discardSelected, { ok: true, summary: "Updated working tree" });

        const commitDefault = await client.commitThreadChanges("thr_1", "feat: add vcs helpers");
        assert.deepEqual(commitDefault, {
            ok: true,
            summary: "Committed changes",
            commitHash: "abc1234",
        });
        await client.commitThreadChanges("thr_1", "fix: stage all", true);
        await client.commitThreadChanges("thr_1", "fix: staged only", false);

        assert.deepEqual(calls, [
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/diff?ignoreWhitespace=1",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/diff?baseRef=origin%2Fmain&ignoreWhitespace=1",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/diff",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr%2F1/vcs/stage",
                method: "POST",
                body: { paths: ["src/a.ts", "src/b.ts"] },
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/stage",
                method: "POST",
                body: {},
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/unstage",
                method: "POST",
                body: { paths: ["src/a.ts"] },
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/unstage",
                method: "POST",
                body: {},
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/discard",
                method: "POST",
                body: { paths: ["src/a.ts"] },
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/commit",
                method: "POST",
                body: { message: "feat: add vcs helpers" },
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/commit",
                method: "POST",
                body: { message: "fix: stage all", stageAll: true },
            },
            {
                url: "http://127.0.0.1:4310/api/threads/thr_1/vcs/commit",
                method: "POST",
                body: { message: "fix: staged only", stageAll: false },
            },
        ]);

        client.disconnect();
    });

    it("hydrates pendingQuestions, handles question.requested/resolved, and dispatches question.answer", async () => {
        const initial = createInitialHarnessClientState();
        assert.deepEqual(initial.pendingQuestions, []);

        const q1: UserQuestionRecord = {
            id: "q_1",
            threadId: "thr_1",
            turnId: "turn_1",
            source: "driver",
            header: "Database",
            prompt: "Which database should we target?",
            options: [
                { id: "pg", label: "PostgreSQL" },
                { id: "sqlite", label: "SQLite" },
            ],
            allowFreeText: true,
            status: "pending",
            createdAt: "2026-01-01T00:00:01.000Z",
        };
        const q2: UserQuestionRecord = {
            id: "q_2",
            threadId: "thr_1",
            turnId: "turn_2",
            source: "driver",
            prompt: "Confirm deployment target?",
            status: "pending",
            createdAt: "2026-01-01T00:00:02.000Z",
        };

        const afterShell = applyShellSnapshot(
            initial,
            makeShellSnapshot({
                seq: 10,
                threads: [makeThread("thr_1")],
                pendingQuestions: [q1],
            }),
        );
        assert.deepEqual(afterShell.pendingQuestions, [q1]);

        const afterThread = applyThreadSnapshot(
            setActiveThread(afterShell, "thr_1"),
            makeThreadSnapshot({
                seq: 10,
                thread: makeThread("thr_1"),
                pendingQuestions: [q1],
            }),
        );
        assert.deepEqual(afterThread.pendingQuestions, [q1]);
        assert.deepEqual(afterThread.threadDetails.thr_1?.pendingQuestions, [q1]);

        const afterRequested = applyEventEnvelope(afterThread, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:02.000Z",
            threadId: "thr_1",
            event: {
                type: "question.requested",
                question: q2,
            },
        });
        assert.deepEqual(
            afterRequested.pendingQuestions.map((q) => q.id),
            ["q_1", "q_2"],
        );
        assert.deepEqual(
            afterRequested.threadDetails.thr_1?.pendingQuestions.map((q) => q.id),
            ["q_1", "q_2"],
        );

        const afterResolved = applyEventEnvelope(afterRequested, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:03.000Z",
            threadId: "thr_1",
            event: {
                type: "question.resolved",
                question: { ...q1, status: "answered", selectedOptionIds: ["pg"] },
            },
        });
        assert.deepEqual(
            afterResolved.pendingQuestions.map((q) => q.id),
            ["q_2"],
        );
        assert.deepEqual(
            afterResolved.threadDetails.thr_1?.pendingQuestions.map((q) => q.id),
            ["q_2"],
        );

        // Verify client.answerQuestion dispatches question.answer command
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });
        client.connect();
        sockets[0].open();
        sockets[0].receiveServer({
            type: "hello_ok",
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
            eventLogId: "log_q1",
            latestSeq: 1,
        });

        const answerPromise = client.answerQuestion("q_1", {
            selectedOptionIds: ["pg"],
            answer: "Use Postgres 16",
        });
        const sent = sockets[0].sent;
        const cmdMsg = sent.find(
            (msg): msg is Extract<WsClientMessage, { type: "command" }> =>
                msg.type === "command" && msg.command.type === "question.answer",
        );
        assert.ok(cmdMsg !== undefined);
        assert.deepEqual(cmdMsg.command, {
            type: "question.answer",
            questionId: "q_1",
            selectedOptionIds: ["pg"],
            answer: "Use Postgres 16",
        });
        sockets[0].receiveServer({
            type: "command_ack",
            requestId: cmdMsg.requestId,
            result: { ok: true },
        });
        assert.deepEqual(await answerPromise, { ok: true });
        client.disconnect();
    });

    it("projects triggers, channel bindings, plan steps, capped tool_call output deltas, and trigger/channel commands", async () => {
        const initial = createInitialHarnessClientState();
        const trigger1 = {
            id: "trg_1",
            threadId: "thr_1",
            label: "Nightly CI Watch",
            enabled: true,
            once: false,
            match: "any" as const,
            matchers: [{ kind: "timer" as const, cron: "0 2 * * *" }],
            deliveryMode: "followUp" as const,
            contextMode: "shared" as const,
            prompt: "Check CI",
            triggerCount: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const binding1 = {
            id: "bnd_1",
            threadId: "thr_1",
            channelId: "ch_tg",
            label: "Ops Telegram",
            targetChatId: "12345",
            inboundEnabled: true,
            outboundEnabled: true,
            replyMode: "fallback" as const,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const steps1 = [
            { id: "s1", title: "Inspect contracts", status: "done" as const },
            { id: "s2", title: "Wire client runtime", status: "in_progress" as const },
        ];

        const afterShell = applyShellSnapshot(
            initial,
            makeShellSnapshot({
                seq: 10,
                threads: [makeThread("thr_1")],
                triggers: [trigger1],
                channelBindings: [binding1],
            }),
        );
        assert.deepEqual(afterShell.triggers, [trigger1]);
        assert.deepEqual(afterShell.channelBindings, [binding1]);

        const afterThread = applyThreadSnapshot(
            setActiveThread(afterShell, "thr_1"),
            makeThreadSnapshot({
                seq: 10,
                thread: makeThread("thr_1"),
                triggers: [trigger1],
                channelBindings: [binding1],
                planSteps: steps1,
                items: [
                    {
                        kind: "tool_call",
                        id: "tc_stream",
                        threadId: "thr_1",
                        turnId: "turn_1",
                        seq: 1,
                        callId: "call_stream",
                        toolName: "ds_bash_run",
                        source: "bridge",
                        input: { command: "pnpm test" },
                        status: "running",
                        exitCode: undefined,
                        createdAt: "2026-01-01T00:00:01.000Z",
                    },
                ],
            }),
        );
        assert.deepEqual(afterThread.threadDetails.thr_1?.triggers, [trigger1]);
        assert.deepEqual(afterThread.threadDetails.thr_1?.channelBindings, [binding1]);
        assert.deepEqual(afterThread.threadDetails.thr_1?.planSteps, steps1);

        // Stream output deltas and verify appending + 512KB cap while preserving fields
        const afterDelta1 = applyEventEnvelope(afterThread, {
            seq: 11,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:02.000Z",
            threadId: "thr_1",
            event: {
                type: "item.delta",
                threadId: "thr_1",
                turnId: "turn_1",
                itemId: "tc_stream",
                field: "output",
                delta: "line 1\n",
            },
        });
        const afterDelta2 = applyEventEnvelope(afterDelta1, {
            seq: 12,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:03.000Z",
            threadId: "thr_1",
            event: {
                type: "item.delta",
                threadId: "thr_1",
                turnId: "turn_1",
                itemId: "tc_stream",
                field: "output",
                delta: "line 2\n",
            },
        });
        const streamedItem = afterDelta2.threadDetails.thr_1?.items[0];
        assert.equal(streamedItem?.kind, "tool_call");
        if (streamedItem?.kind === "tool_call") {
            assert.equal(streamedItem.output, "line 1\nline 2\n");
            assert.equal(streamedItem.toolName, "ds_bash_run");
            assert.deepEqual(streamedItem.input, { command: "pnpm test" });
        }

        // Verify 512KB cap on very large output delta
        const bigChunk = "x".repeat(600 * 1024) + "TAIL_MARKER";
        const afterBigDelta = applyEventEnvelope(afterDelta2, {
            seq: 13,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:04.000Z",
            threadId: "thr_1",
            event: {
                type: "item.delta",
                threadId: "thr_1",
                turnId: "turn_1",
                itemId: "tc_stream",
                field: "output",
                delta: bigChunk,
            },
        });
        const cappedItem = afterBigDelta.threadDetails.thr_1?.items[0];
        assert.equal(cappedItem?.kind, "tool_call");
        if (cappedItem?.kind === "tool_call") {
            assert.ok((cappedItem.output?.length ?? 0) <= 512 * 1024);
            assert.ok(cappedItem.output?.endsWith("TAIL_MARKER"));
        }

        // Handle triggers.updated, channel_bindings.updated, thread.plan_updated
        const trigger2 = { ...trigger1, id: "trg_2", label: "Deploy Watch" };
        const afterTriggers = applyEventEnvelope(afterBigDelta, {
            seq: 14,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:05.000Z",
            threadId: "thr_1",
            event: {
                type: "triggers.updated",
                threadId: "thr_1",
                triggers: [trigger1, trigger2],
            },
        });
        assert.equal(afterTriggers.triggers.length, 2);
        assert.equal(afterTriggers.threadDetails.thr_1?.triggers.length, 2);

        const afterBindings = applyEventEnvelope(afterTriggers, {
            seq: 15,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:06.000Z",
            threadId: "thr_1",
            event: {
                type: "channel_bindings.updated",
                threadId: "thr_1",
                bindings: [],
            },
        });
        assert.equal(afterBindings.channelBindings.length, 0);
        assert.equal(afterBindings.threadDetails.thr_1?.channelBindings.length, 0);

        const steps2 = [
            { id: "s1", title: "Inspect contracts", status: "done" as const },
            { id: "s2", title: "Wire client runtime", status: "done" as const },
        ];
        const afterPlan = applyEventEnvelope(afterBindings, {
            seq: 16,
            eventLogId: "log_v1",
            timestamp: "2026-01-01T00:00:07.000Z",
            threadId: "thr_1",
            event: {
                type: "thread.plan_updated",
                threadId: "thr_1",
                steps: steps2,
            },
        });
        assert.deepEqual(afterPlan.threadDetails.thr_1?.planSteps, steps2);
        assert.deepEqual(afterPlan.threads.thr_1?.planSteps, steps2);

        // Verify trigger/channel/bot thread commands on HarnessClient
        const sockets: FakeWebSocket[] = [];
        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4310",
            webSocketFactory: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
        });
        client.connect();
        sockets[0].open();
        sockets[0].receiveServer({
            type: "hello_ok",
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
            eventLogId: "log_trg",
            latestSeq: 1,
        });

        const sendAndAck = async (promise: Promise<unknown>, expectedType: string) => {
            const cmdMsg = [...sockets[0].sent]
                .reverse()
                .find(
                    (msg): msg is Extract<WsClientMessage, { type: "command" }> =>
                        msg.type === "command" && msg.command.type === expectedType,
                );
            assert.ok(cmdMsg !== undefined, `Expected command ${expectedType}`);
            sockets[0].receiveServer({
                type: "command_ack",
                requestId: cmdMsg.requestId,
                result: { ok: true },
            });
            await promise;
            return cmdMsg.command;
        };

        const c1 = await sendAndAck(
            client.upsertTrigger({
                threadId: "thr_1",
                label: "Watch build",
                matchers: [{ kind: "timer", afterMs: 5000 }],
            }),
            "trigger.upsert",
        );
        assert.equal(c1.type, "trigger.upsert");

        const c2 = await sendAndAck(
            client.setTriggerEnabled("trg_1", false),
            "trigger.set_enabled",
        );
        assert.deepEqual(c2, { type: "trigger.set_enabled", triggerId: "trg_1", enabled: false });

        const c3 = await sendAndAck(client.fireTrigger("trg_1", { manual: true }), "trigger.fire");
        assert.deepEqual(c3, {
            type: "trigger.fire",
            triggerId: "trg_1",
            payload: { manual: true },
        });

        const c4 = await sendAndAck(client.deleteTrigger("trg_1"), "trigger.delete");
        assert.deepEqual(c4, { type: "trigger.delete", triggerId: "trg_1" });

        const c5 = await sendAndAck(
            client.upsertChannelBinding({
                threadId: "thr_1",
                channelId: "ch_tg",
                replyMode: "explicit_only",
            }),
            "channel_binding.upsert",
        );
        assert.equal(c5.type, "channel_binding.upsert");

        const c6 = await sendAndAck(client.deleteChannelBinding("bnd_1"), "channel_binding.delete");
        assert.deepEqual(c6, { type: "channel_binding.delete", bindingId: "bnd_1" });

        const c7 = await sendAndAck(
            client.createThread({
                projectId: "proj_1",
                isBot: true,
                botPersona: { name: "Ops Bot", enabled: true },
            }),
            "thread.create",
        );
        assert.equal(c7.type, "thread.create");
        if (c7.type === "thread.create") {
            assert.equal(c7.isBot, true);
            assert.deepEqual(c7.botPersona, { name: "Ops Bot", enabled: true });
        }

        const c8 = await sendAndAck(
            client.updateThread({
                threadId: "thr_1",
                isBot: false,
                botPersona: null,
            }),
            "thread.update",
        );
        assert.equal(c8.type, "thread.update");
        if (c8.type === "thread.update") {
            assert.equal(c8.isBot, false);
            assert.equal(c8.botPersona, null);
        }

        client.disconnect();
    });
});
