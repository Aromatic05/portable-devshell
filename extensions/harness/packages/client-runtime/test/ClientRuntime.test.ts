import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    DEFAULT_GLOBAL_SETTINGS,
    HARNESS_PROTOCOL_VERSION,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    ChannelBase,
    Endpoint,
    Event,
    Rpc,
    type WebSocketClientLike,
} from "@portable-devshell/shared";
import * as CR from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const rej: typeof assert.rejects = assert.rejects;
const T0 = "2026-01-01T00:00:00.000Z";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BASE = "http://127.0.0.1:4310";

class FakeWs implements CR.WebSocketLike {
    readyState: number = CR.WS_READY_STATE_CONNECTING;
    readonly sent: C.WsClientMessage[] = [];
    closedWith?: { code?: number; reason?: string };
    #ls = new Map<string, Set<(e: unknown) => void>>();
    constructor(readonly url: string) {}
    send(data: string) {
        if (this.readyState !== CR.WS_READY_STATE_OPEN) throw new Error("Socket is not open");
        this.sent.push(JSON.parse(data) as C.WsClientMessage);
    }
    close(code?: number, reason?: string) {
        if (this.readyState === CR.WS_READY_STATE_CLOSED) return;
        this.readyState = CR.WS_READY_STATE_CLOSED;
        this.closedWith = { code, reason };
        this.#emit("close", { code: code ?? 1000, reason: reason ?? "", wasClean: true });
    }
    addEventListener(t: string, l: (e: unknown) => void) {
        const s = this.#ls.get(t) ?? new Set();
        s.add(l);
        this.#ls.set(t, s);
    }
    removeEventListener(t: string, l: (e: unknown) => void) {
        this.#ls.get(t)?.delete(l);
    }
    open() {
        this.readyState = CR.WS_READY_STATE_OPEN;
        this.#emit("open", {});
    }
    recv(msg: C.WsServerMessage) {
        this.#emit("message", { data: JSON.stringify(msg) });
    }
    drop(code = 1006, reason = "network drop") {
        this.readyState = CR.WS_READY_STATE_CLOSED;
        this.#emit("close", { code, reason, wasClean: false });
    }
    #emit(t: string, e: unknown) {
        for (const l of [...(this.#ls.get(t) ?? [])]) l(e);
    }
}

const CAPS = Object.fromEntries(
    "streaming,thinking,resume,steer,followUp,fork,rollbackConversation,approvalInterception,mcpInjection,disableBuiltinTools,modelSelection"
        .split(",")
        .map((k) => [k, true]),
) as unknown as C.DriverStatusEntry["capabilities"];
const mkProj = (id = "proj_1"): C.ProjectRecord => ({
    id,
    name: "Portable DevShell",
    target: { instance: "local", path: "/workspace" },
    defaultDriverInstanceId: "drv_native",
    createdAt: T0,
    updatedAt: T0,
});
const mkSes = (sid = "a7k2m9", projectId = "proj_1"): C.SessionRecord => ({
    sid,
    projectId,
    title: "Main session",
    createdAt: T0,
    updatedAt: T0,
});
const mkT = (id = "thr_1", ov: Partial<C.ThreadRecord> = {}): C.ThreadRecord => ({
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
    createdAt: T0,
    updatedAt: T0,
    ...ov,
});
const mkTurn = (
    id = "turn_1",
    threadId = "thr_1",
    ov: Partial<C.TurnRecord> = {},
): C.TurnRecord => ({
    id,
    threadId,
    state: "running",
    inputText: "Fix tests",
    mode: "followUp",
    startedAt: "2026-01-01T00:01:00.000Z",
    ...ov,
});
const mkDrv = (
    id = "drv_native",
    driver: C.DriverStatusEntry["config"]["driver"] = "native",
    ov: {
        name?: string;
        model?: string;
        caps?: Partial<C.DriverStatusEntry["capabilities"]>;
        version?: string;
    } = {},
): C.DriverStatusEntry => ({
    config: {
        id,
        name: ov.name ?? "Native",
        driver,
        enabled: true,
        ...(ov.model ? { model: ov.model } : {}),
    },
    capabilities: { ...CAPS, ...ov.caps },
    available: true,
    ...(ov.version ? { version: ov.version } : {}),
});
const mkShell = (ov: Partial<C.ShellSnapshot> = {}): C.ShellSnapshot => ({
    eventLogId: "log_v1",
    seq: 10,
    projects: [mkProj()],
    sessions: [mkSes()],
    threads: [mkT()],
    pendingApprovals: [],
    drivers: [mkDrv("drv_native", "native", { model: "gpt-5" })],
    instances: [{ name: "local", ready: true, kind: "local" }],
    channels: [{ id: "ch_1", kind: "telegram", name: "Ops Bot", connected: true }],
    controlConnected: true,
    ...ov,
});
const mkDetail = (ov: Partial<C.ThreadDetailSnapshot> = {}): C.ThreadDetailSnapshot => ({
    eventLogId: "log_v1",
    seq: 10,
    thread: mkT(),
    turns: [],
    items: [],
    children: [],
    pendingApprovals: [],
    diff: [],
    diffComments: [],
    ...ov,
});
const mkAppr = (id = "appr_1", threadId = "thr_1", ov: Partial<C.ApprovalRecord> = {}) =>
    ({
        id,
        threadId,
        threadPath: "/a7k2m9/main",
        source: "bridge",
        toolName: "ds_bash_run",
        summary: "Run pnpm test",
        status: "pending",
        createdAt: T0,
        ...ov,
    }) as C.ApprovalRecord;
const mkMem = (id = "mem_1", ov: Partial<C.MemoryRecord> = {}): C.MemoryRecord => ({
    id,
    scope: "global",
    key: id,
    title: id,
    content: "content",
    tags: [],
    createdAt: T0,
    updatedAt: T0,
    ...ov,
});
const mkItem = (kind: string, id: string, extra: Record<string, unknown> = {}) =>
    ({
        kind,
        id,
        threadId: "thr_1",
        turnId: "turn_1",
        seq: 10,
        createdAt: T0,
        ...extra,
    }) as unknown as C.StepItem;
const mkDC = (
    id: string,
    body: string,
    ov: Partial<C.DiffCommentRecord> = {},
): C.DiffCommentRecord => ({
    id,
    threadId: "thr_1",
    filePath: "src/Client.ts",
    line: 12,
    body,
    resolved: false,
    createdAt: T0,
    ...ov,
});
const env = (
    seq: number,
    event: C.HarnessEvent,
    threadId?: string,
    eventLogId = "log_v1",
    projectId?: string,
): C.StoredEventEnvelope => ({
    seq,
    eventLogId,
    timestamp: T0,
    ...(threadId ? { threadId } : {}),
    ...(projectId ? { projectId } : {}),
    event,
});
const dEv = (
    seq: number,
    itemId: string,
    field: "text" | "output",
    delta: string,
    extra: Record<string, unknown> = {},
    log = "log_v1",
) =>
    env(
        seq,
        {
            type: "item.delta",
            threadId: "thr_1",
            turnId: "turn_1",
            itemId,
            field,
            delta,
            ...extra,
        } as C.HarnessEvent,
        "thr_1",
        log,
    );
const jsonResp = (data: unknown, status = 200, bodyText = "") => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    json: async () => data,
    text: async () => bodyText,
});
const handshake = (ws: FakeWs, eventLogId = "log_v1", latestSeq = 10) => {
    ws.open();
    eq(ws.sent[0]?.type, "hello");
    ws.recv({
        type: "hello_ok",
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        eventLogId,
        latestSeq,
    });
};
const cmds = (ws: FakeWs) =>
    ws.sent.filter(
        (m): m is Extract<C.WsClientMessage, { type: "command" }> => m.type === "command",
    );
const ackAll = (ws: FakeWs, frames = cmds(ws)) =>
    frames.forEach((f) =>
        ws.recv({ type: "command_ack", requestId: f.requestId, result: { ok: true } }),
    );
function mkClient(opts: Partial<ConstructorParameters<typeof CR.HarnessClient>[0]> = {}) {
    const sockets: FakeWs[] = [];
    const client = new CR.HarnessClient({
        baseUrl: BASE,
        webSocketFactory: (url) => {
            const ws = new FakeWs(url);
            sockets.push(ws);
            return ws;
        },
        ...opts,
    });
    return { client, sockets };
}

describe("HarnessClient & ConnectionSupervisor", () => {
    it("completes handshake, hydrates snapshots, streams item.delta chunks, and caches thread cursors", () => {
        const { client, sockets } = mkClient({
            baseUrl: `${BASE}/web/extensions/harness`,
            token: "secret-tok",
            clientKind: "web",
            clientId: "client_1",
        });
        const { subscribe, getSnapshot } = client;
        const snaps = [getSnapshot()];
        const unsub = subscribe((next) => snaps.push(next));

        client.connect();
        eq(sockets[0].url, "ws://127.0.0.1:4310/web/extensions/harness/ws?token=secret-tok");
        eq(getSnapshot().connectionState, "connecting");
        handshake(sockets[0]);
        eq(getSnapshot().connectionState, "connected");
        const hello = {
            type: "hello",
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            clientKind: "web",
            clientId: "client_1",
        };
        deq(sockets[0].sent.slice(0, 2), [hello, { type: "subscribe_shell" }]);

        sockets[0].recv({ type: "shell_snapshot", snapshot: mkShell() });
        const sh = getSnapshot();
        deq([sh.eventLogId, sh.shellSeq, sh.controlConnected], ["log_v1", 10, true]);
        eq(sh.projects.proj_1.name, "Portable DevShell");
        eq(sh.sessions.a7k2m9.title, "Main session");
        eq(sh.threads.thr_1.path, "/a7k2m9/main");
        eq(sh.drivers.length, 1);
        eq(sh.instances[0].name, "local");
        eq(sh.channels[0].name, "Ops Bot");

        client.selectThread("thr_1");
        deq(sockets[0].sent[2], { type: "subscribe_thread", threadId: "thr_1" });
        const child = mkT("thr_child", {
            path: "/a7k2m9/main/reviewer",
            parentThreadId: "thr_1",
            parentPath: "/a7k2m9/main",
            origin: "agent",
            driverKind: "codex",
        });
        sockets[0].recv({ type: "thread_snapshot", snapshot: mkDetail({ children: [child] }) });
        eq(getSnapshot().threads.thr_child.path, "/a7k2m9/main/reviewer");
        ok(getSnapshot().threadDetails.thr_1);

        const appr = mkAppr("appr_1", "thr_1", { turnId: "turn_1" });
        const mem = mkMem("mem_1", {
            scope: "project",
            projectId: "proj_1",
            key: "style",
            title: "Formatting",
            content: "Use 4-space indentation",
            tags: ["lint"],
        });
        const thinkIt = mkItem("thinking", "item_think", {
            seq: 12,
            text: "Plan: ",
            streaming: true,
        });
        const msgIt = mkItem("assistant_message", "item_msg", {
            seq: 14,
            text: "Hello",
            streaming: true,
        });
        const toolIt = mkItem("tool_call", "item_tool", {
            seq: 17,
            callId: "call_1",
            toolName: "ds_bash_run",
            source: "bridge",
            input: { command: "pnpm test" },
            status: "running",
        });
        const apprIt = mkItem("approval", "item_appr", {
            seq: 20,
            approvalId: "appr_1",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Run pnpm test",
            status: "pending",
        });
        const ckRef = "refs/harness/checkpoints/thr_1/turn_1";
        const dc1 = mkDC("dc_1", "Add jitter test", { filePath: "src/Transport.ts", line: 42 });
        const tEnv = (seq: number, e: C.HarnessEvent) => env(seq, e, "thr_1");
        const ckEv: C.HarnessEvent = {
            type: "checkpoint.recorded",
            threadId: "thr_1",
            turnId: "turn_1",
            checkpointRef: ckRef,
        };
        sockets[0].recv({
            type: "event_delta",
            events: [
                tEnv(11, { type: "turn.started", turn: mkTurn() }),
                tEnv(12, { type: "item.appended", item: thinkIt }),
                dEv(13, "item_think", "text", "run tests", { streaming: false }),
                tEnv(14, { type: "item.appended", item: msgIt }),
                dEv(15, "item_msg", "text", ", world"),
                dEv(16, "item_msg", "text", "!", { streaming: false }),
                tEnv(17, { type: "item.appended", item: toolIt }),
                dEv(18, "item_tool", "output", "pass 1\n"),
                dEv(19, "item_tool", "output", "pass 2\n", {
                    status: "completed",
                    durationMs: 320,
                }),
                tEnv(20, { type: "item.appended", item: apprIt }),
                tEnv(21, { type: "approval.requested", approval: appr }),
                env(22, { type: "memory.upserted", memory: mem }),
                tEnv(23, { type: "diff.comment_added", comment: dc1 }),
                tEnv(24, ckEv),
            ],
        });

        const mid = getSnapshot();
        deq(
            [mid.shellSeq, mid.threads.thr_1.runState, mid.threads.thr_1.pendingApprovalCount],
            [24, "running", 1],
        );
        eq(mid.pendingApprovals.appr_1.toolName, "ds_bash_run");
        eq(mid.memories.mem_1.title, "Formatting");
        const det = mid.threadDetails.thr_1;
        eq(det.seq, 24);
        eq(det.turns[0].checkpointRef, ckRef);
        eq(det.diffComments[0]?.body, "Add jitter test");
        const byI = (id: string) => det.items.find((i) => i.id === id);
        const th = byI("item_think");
        ok(th?.kind === "thinking" && th.text === "Plan: run tests" && !th.streaming);
        const ms = byI("item_msg");
        ok(ms?.kind === "assistant_message" && ms.text === "Hello, world!" && !ms.streaming);
        const tl = byI("item_tool");
        ok(
            tl?.kind === "tool_call" &&
                tl.output === "pass 1\npass 2\n" &&
                tl.status === "completed",
        );
        eq(tl.durationMs, 320);

        const doneTurn = mkTurn("turn_1", "thr_1", {
            state: "completed",
            checkpointRef: ckRef,
            finishedAt: T0,
        });
        const okAppr = {
            ...appr,
            status: "approved" as const,
            decision: "approve" as const,
            resolvedAt: T0,
        };
        sockets[0].recv({
            type: "event_delta",
            events: [
                env(25, { type: "approval.resolved", approval: okAppr }, "thr_1"),
                env(26, { type: "memory.deleted", memoryId: "mem_1" }),
                env(27, { type: "turn.completed", turn: doneTurn }, "thr_1"),
            ],
        });
        const fin = getSnapshot();
        eq(fin.threads.thr_1.pendingApprovalCount, 0);
        eq(fin.pendingApprovals.appr_1, undefined);
        eq(fin.memories.mem_1, undefined);
        eq(fin.threads.thr_1.runState, "completed");
        const rAp = fin.threadDetails.thr_1.items.find((i) => i.id === "item_appr");
        ok(rAp?.kind === "approval" && rAp.status === "approved" && rAp.decision === "approve");

        client.selectThread("thr_child");
        deq(sockets[0].sent.slice(3, 5), [
            { type: "unsubscribe_thread", threadId: "thr_1" },
            { type: "subscribe_thread", threadId: "thr_child" },
        ]);
        ok(getSnapshot().threadDetails.thr_1);
        client.selectThread("thr_1");
        deq(sockets[0].sent.slice(5, 7), [
            { type: "unsubscribe_thread", threadId: "thr_child" },
            {
                type: "subscribe_thread",
                threadId: "thr_1",
                cursor: { eventLogId: "log_v1", seq: 27 },
            },
        ]);
        ok(snaps.length > 5);
        unsub();
        client.disconnect();
    });

    it("deduplicates stale events and resyncs when eventLogId rotates", async () => {
        const { client, sockets } = mkClient({
            backoffBaseMs: 20,
            backoffMaxMs: 50,
            random: () => 0.5,
        });
        client.connect();
        handshake(sockets[0], "log_A", 10);
        sockets[0].recv({
            type: "shell_snapshot",
            snapshot: mkShell({ eventLogId: "log_A", seq: 10 }),
        });
        client.selectThread("thr_1");
        const baseMsg = mkItem("assistant_message", "msg_1", { text: "Base", streaming: true });
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({ eventLogId: "log_A", seq: 10, items: [baseMsg] }),
        });

        const ws0 = sockets[0];
        const d11 = dEv(11, "msg_1", "text", " + chunk", {}, "log_A");
        ws0.recv({ type: "event_delta", events: [d11] });
        const after11 = client.getSnapshot();
        eq(after11.shellSeq, 11);
        ws0.recv({ type: "event_delta", events: [d11, { ...d11, seq: 9 }] });
        eq(client.getSnapshot(), after11);
        const it0 = client.getSnapshot().threadDetails.thr_1.items[0];
        ok(it0.kind === "assistant_message" && it0.text === "Base + chunk");
        const sentBefore = ws0.sent.length;
        ws0.recv({ type: "event_delta", events: [dEv(1, "msg_1", "text", " NO", {}, "log_B")] });
        deq([client.getSnapshot().needsResync, client.getSnapshot().eventLogId], [true, "log_A"]);
        deq(ws0.sent.slice(sentBefore), [
            { type: "subscribe_shell" },
            { type: "subscribe_thread", threadId: "thr_1" },
        ]);
        ws0.recv({ type: "shell_snapshot", snapshot: mkShell({ eventLogId: "log_B", seq: 3 }) });
        const sB = client.getSnapshot();
        deq(
            [sB.needsResync, sB.eventLogId, sB.shellSeq, sB.threadDetails.thr_1],
            [false, "log_B", 3, undefined],
        );
        ws0.drop(1006, "blip");
        await sleep(40);
        eq(sockets.length, 2);
        handshake(sockets[1], "log_B", 5);
        deq(sockets[1].sent.slice(1, 3), [
            { type: "subscribe_shell", cursor: { eventLogId: "log_B", seq: 3 } },
            { type: "subscribe_thread", threadId: "thr_1" },
        ]);
        sockets[1].drop(1006, "server reset");
        await sleep(70);
        eq(sockets.length, 3);
        handshake(sockets[2], "log_C", 1);
        eq(client.getSnapshot().needsResync, true);
        deq(sockets[2].sent[1], { type: "subscribe_shell" });
        client.disconnect();
    });

    it("correlates commands by requestId, rejects on disconnect without auto-replay, and times out", async () => {
        const { client, sockets } = mkClient({
            backoffBaseMs: 20,
            backoffMaxMs: 40,
            commandTimeoutMs: 500,
            random: () => 0.25,
        });
        await rej(
            () => client.abortThread("thr_1"),
            /Cannot send command "thread\.abort" while connection is disconnected/,
        );

        client.connect();
        handshake(sockets[0]);
        const p1 = client.createProject({
            name: "Alpha",
            target: { instance: "local", path: "/alpha" },
        });
        const p2 = client.sendMessage({ threadId: "thr_1", message: "Hello", mode: "steer" });
        const f2 = cmds(sockets[0]);
        eq(f2.length, 2);
        const cTypes = (xs: ReturnType<typeof cmds>) => xs.map((f) => f.command.type);
        deq(cTypes(f2), ["project.create", "thread.send"]);
        assert.notEqual(f2[0].requestId, f2[1].requestId);
        sockets[0].recv({
            type: "command_error",
            requestId: f2[1].requestId,
            code: "STEER_UNSUPPORTED",
            message: "Driver does not support steer",
            detail: { driver: "acp" },
        });
        sockets[0].recv({
            type: "command_ack",
            requestId: f2[0].requestId,
            result: { projectId: "proj_alpha" },
        });
        deq(await p1, { projectId: "proj_alpha" });
        await rej(
            () => p2,
            (e: unknown) =>
                e instanceof CR.HarnessCommandError &&
                e.code === "STEER_UNSUPPORTED" &&
                e.requestId === f2[1].requestId &&
                (e.detail as { driver?: string })?.driver === "acp",
        );
        const pending = client.terminateThread("thr_1", "done");
        eq(sockets[0].sent.length, 5);
        sockets[0].drop(1006, "socket died");
        await rej(() => pending, /Connection lost before command ack/);
        await sleep(40);
        eq(sockets.length, 2);
        handshake(sockets[1]);
        const s1Types = sockets[1].sent.map((m) => m.type);
        deq(s1Types, ["hello", "subscribe_shell"]);
        const conv = [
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
            client.upsertDriver({ id: "drv_2", name: "Claude", driver: "claude", enabled: true }),
        ];
        const batch = cmds(sockets[1]);
        const expTypes = [
            "thread.create",
            "thread.abort",
            "thread.rollback",
            "thread.switch_driver",
            "approval.resolve",
            "memory.upsert",
            "memory.delete",
            "diff.add_comment",
            "driver.upsert",
        ];
        deq(cTypes(batch), expTypes);
        ackAll(sockets[1], batch);
        await Promise.all(conv);
        await rej(() => client.abortThread("thr_1", { timeoutMs: 25 }), /timed out after 25ms/);
        client.disconnect();
    });

    it("handles probeConnection, auth_failed close codes, backoff math, handshake timeout 4000, and dynamic tokens", async () => {
        for (const [att, rnd, exp] of [
            [1, 0, 200],
            [1, 1, 400],
            [2, 1, 800],
            [10, 1, 15_000],
            [10, 0, 7_500],
        ] as const) {
            eq(
                CR.computeReconnectDelayMs(att, 400, 15_000, () => rnd),
                exp,
            );
        }
        const httpsBase = "https://dev.example.com/web/extensions/harness/";
        eq(CR.deriveWebSocketUrl(httpsBase), "wss://dev.example.com/web/extensions/harness/ws");
        eq(
            CR.deriveRpcUrl(`${httpsBase}//`, "abc"),
            "wss://dev.example.com/web/extensions/harness/rpc?token=abc",
        );

        let nowMs = 1_000;
        const { client: pCli, sockets: pWs } = mkClient({ probeTimeoutMs: 40, now: () => nowMs });
        pCli.connect();
        handshake(pWs[0]);
        const healthyP = pCli.probeConnection();
        const ping = pWs[0].sent.find(
            (m): m is Extract<C.WsClientMessage, { type: "ping" }> => m.type === "ping",
        );
        ok(ping && ping.ts === 1_000);
        pWs[0].recv({ type: "pong", ts: 1_000, serverTs: 1_005 });
        eq(await healthyP, true);
        eq(pWs.length, 1);

        nowMs = 2_000;
        eq(await pCli.probeConnection(), false);
        eq(pWs[0].readyState, CR.WS_READY_STATE_CLOSED);
        eq(pWs.length, 2);
        eq(pCli.getSnapshot().connectionState, "reconnecting");
        handshake(pWs[1]);
        eq(pCli.getSnapshot().connectionState, "connected");
        pCli.disconnect();

        const { client: aCli, sockets: aWs } = mkClient({ baseUrl: httpsBase, backoffBaseMs: 10 });
        aCli.connect();
        aWs[0].open();
        aWs[0].drop(4401, "Invalid gateway token");
        eq(aCli.getSnapshot().connectionState, "auth_failed");
        eq(aCli.getSnapshot().connectionError, "Invalid gateway token");
        eq(aWs.length, 1);
        aCli.disconnect();

        let curTok = "tok_initial";
        const seenH: Array<Record<string, string> | undefined> = [];
        const { client: tCli, sockets: tWs } = mkClient({
            baseUrl: `${BASE}///`,
            getToken: () => curTok,
            headers: { Authorization: "Bearer custom-override" },
            handshakeTimeoutMs: 30,
            backoffBaseMs: 20,
            backoffMaxMs: 40,
            random: () => 0.5,
            fetch: async (_u, init) => (seenH.push(init?.headers), jsonResp({ ok: true })),
        });
        await tCli.getHealth();
        deq(
            [seenH[0]?.Authorization, seenH[0]?.authorization],
            ["Bearer custom-override", undefined],
        );
        tCli.connect();
        eq(tWs[0].url, "ws://127.0.0.1:4310/ws?token=tok_initial");
        tWs[0].open();
        curTok = "tok_refreshed";
        await sleep(90);
        eq(tWs[0].closedWith?.code, 4000);
        ok(tWs.length >= 2 && tWs[1].url === "ws://127.0.0.1:4310/ws?token=tok_refreshed");
        tCli.disconnect();
    });

    it("supports HTTP endpoints, Wave 1A/2/A VCS & workspace helpers, and typed 404 errors", async () => {
        const calls: Array<{
            url: string;
            method?: string;
            headers?: Record<string, string>;
            body?: string;
        }> = [];
        const diffData = {
            files: [
                {
                    path: "src/index.ts",
                    status: "modified",
                    additions: 2,
                    deletions: 1,
                    patch: "@@ -1 +1,2 @@",
                },
            ],
        };
        const dirData = {
            instance: "local",
            path: "/workspace",
            parentPath: "/",
            homePath: "/home/dev",
            entries: [{ name: "repo", path: "/workspace/repo", kind: "directory" }],
            exists: true,
        };
        const fileRes = {
            path: "src/Client.ts",
            content: "export class HarnessClient {}",
            truncated: false,
        };
        const attRes = {
            id: "att_1",
            name: "screen.png",
            mimeType: "image/png",
            size: 12,
            url: "/api/attachments/att_1",
        };
        const vcsRes = {
            isGitRepo: true,
            currentBranch: "main",
            branches: [{ name: "main", current: true }],
        };
        const memRes = { memories: [mkMem("mem_1", { scope: "project", projectId: "proj_1" })] };
        const olderItemsRes = {
            items: [
                mkItem("user_message", "it_1", { seq: 10, text: "msg-10" }),
                mkItem("user_message", "it_2", { seq: 12, text: "msg-12" }),
            ],
            hasMore: false,
            oldestSeq: 10,
        };
        const routes: Array<[string, unknown]> = [
            ["/api/health", { ok: true, version: "0.1.0", eventLogId: "log_1" }],
            ["/api/threads/search", { threads: [mkT("thr_search")] }],
            ["/api/threads/thr_1/files", { files: ["src/Client.ts", "src/Projection.ts"] }],
            ["/api/threads/thr_1/file?", fileRes],
            ["/api/attachments", attRes],
            ["/api/threads/thr_1/exec", { stdout: "ok\n", stderr: "", exitCode: 0 }],
            ["/api/fs/dirs", dirData],
            ["/vcs/commit-message", { message: "feat: enhance" }],
            ["/vcs/commit", { ok: true, summary: "Committed changes", commitHash: "abc1234" }],
            ["/vcs/push", { ok: true, summary: "pushed" }],
            ["/vcs/pr", { ok: true, summary: "opened", prUrl: "https://example/pr/1" }],
            ["/vcs/", { ok: true, summary: "Updated working tree" }],
            ["/api/threads/thr_1/vcs", vcsRes],
            ["/api/threads/thr_1/items?beforeSeq=12&limit=50", olderItemsRes],
            [
                "/api/threads/thr_1/ports",
                {
                    ports: [{ port: 3000, pid: 42, command: "vite", url: "http://127.0.0.1:3000" }],
                },
            ],
            ["/diff", diffData],
            ["/api/threads/thr_1", mkDetail()],
            ["/api/memories", memRes],
        ];
        const mockFetch: CR.FetchLike = async (url, init) => {
            calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
            const hit = routes.find(([pat]) => url.includes(pat));
            return hit ? jsonResp(hit[1]) : jsonResp({}, 404, "not found");
        };

        const { client, sockets } = mkClient({
            baseUrl: `${BASE}/`,
            getToken: () => "tok_123",
            fetch: mockFetch,
        });
        eq((await client.getHealth()).ok, true);
        eq(calls[0].headers?.authorization, "Bearer tok_123");
        eq((await client.getThreadDetail("thr_1")).thread.id, "thr_1");
        const mems = await client.listMemories({
            scope: "project",
            projectId: "proj_1",
            query: "style",
            limit: 5,
        });
        eq(mems.length, 1);
        eq(calls[2].url, `${BASE}/api/memories?scope=project&projectId=proj_1&q=style&limit=5`);
        const searched = await client.searchThreads({
            query: "fix",
            projectId: "proj_1",
            limit: 10,
        });
        eq(searched[0].id, "thr_search");
        eq(calls[3].url, `${BASE}/api/threads/search?q=fix&projectId=proj_1&limit=10`);
        await rej(
            () => client.getThreadDetail("missing"),
            (e: unknown) =>
                e instanceof CR.HarnessHttpError && e.status === 404 && e.body === "not found",
        );

        deq((await client.listWorkspaceFiles("thr_1", "Client", 20)).files, [
            "src/Client.ts",
            "src/Projection.ts",
        ]);
        eq(
            (await client.readWorkspaceFile("thr_1", "src/Client.ts")).content,
            "export class HarnessClient {}",
        );
        eq(
            (
                await client.uploadAttachment({
                    name: "screen.png",
                    mimeType: "image/png",
                    dataBase64: "iVBORw0KGgo=",
                })
            ).id,
            "att_1",
        );
        deq(await client.runTerminalCommand("thr_1", "pnpm test"), {
            stdout: "ok\n",
            stderr: "",
            exitCode: 0,
        });
        eq(
            (
                await client.browseDirectory({
                    instance: "local",
                    path: "/workspace",
                    includeHidden: true,
                })
            ).entries.length,
            1,
        );
        eq((await client.getVcsStatus("thr_1")).currentBranch, "main");
        eq((await client.getThreadDiff("thr_1", "origin/main")).files.length, 1);
        deq(
            (await client.getThreadPorts("thr_1")).map((p) => p.port),
            [3000],
        );

        client.connect();
        sockets[0].open();
        client.selectThread("thr_1");
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({
                seq: 20,
                items: [
                    mkItem("user_message", "it_2", { seq: 12, text: "msg-12" }),
                    mkItem("user_message", "it_3", { seq: 13, text: "msg-13" }),
                ],
                hasMoreItems: true,
                oldestItemSeq: 12,
                preparedCompactionReady: true,
            }),
        });
        const older = await client.loadOlderItems("thr_1", 12, 50);
        const det = client.getSnapshot().threadDetails.thr_1!;
        deq(
            [
                older.hasMore,
                older.oldestSeq,
                det.items.map((i) => i.id),
                det.hasMoreItems,
                det.oldestItemSeq,
            ],
            [false, 10, ["it_1", "it_2", "it_3"], false, 10],
        );

        calls.length = 0;
        const okTree = { ok: true, summary: "Updated working tree" };
        eq((await client.getThreadDiff("thr_1", { ignoreWhitespace: true })).files.length, 1);
        await client.getThreadDiff("thr_1", { baseRef: "origin/main", ignoreWhitespace: true });
        await client.getThreadDiff("thr_1", { ignoreWhitespace: false });
        deq(await client.stageThreadChanges("thr/1", ["src/a.ts", "src/b.ts"]), okTree);
        await client.stageThreadChanges("thr_1");
        deq(await client.unstageThreadChanges("thr_1", ["src/a.ts"]), okTree);
        await client.unstageThreadChanges("thr_1");
        deq(await client.discardThreadChanges("thr_1", ["src/a.ts"]), okTree);
        deq(await client.commitThreadChanges("thr_1", "feat: add vcs helpers"), {
            ok: true,
            summary: "Committed changes",
            commitHash: "abc1234",
        });
        await client.commitThreadChanges("thr_1", "fix: stage all", true);
        await client.commitThreadChanges("thr_1", "fix: staged only", false);
        eq((await client.pushThreadChanges("thr_1")).summary, "pushed");
        eq(
            (await client.createPullRequest("thr_1", { title: "PR", draft: true })).prUrl,
            "https://example/pr/1",
        );
        eq((await client.generateCommitMessage("thr_1")).message, "feat: enhance");

        const v = (m: string, p: string, b?: unknown) => [m, p, b];
        deq(
            calls.map((c) => [
                c.method,
                c.url.replace(`${BASE}/api/threads/`, ""),
                c.body ? JSON.parse(c.body) : undefined,
            ]),
            [
                v("GET", "thr_1/diff?ignoreWhitespace=1"),
                v("GET", "thr_1/diff?baseRef=origin%2Fmain&ignoreWhitespace=1"),
                v("GET", "thr_1/diff"),
                v("POST", "thr%2F1/vcs/stage", { paths: ["src/a.ts", "src/b.ts"] }),
                v("POST", "thr_1/vcs/stage", {}),
                v("POST", "thr_1/vcs/unstage", { paths: ["src/a.ts"] }),
                v("POST", "thr_1/vcs/unstage", {}),
                v("POST", "thr_1/vcs/discard", { paths: ["src/a.ts"] }),
                v("POST", "thr_1/vcs/commit", { message: "feat: add vcs helpers" }),
                v("POST", "thr_1/vcs/commit", { message: "fix: stage all", stageAll: true }),
                v("POST", "thr_1/vcs/commit", { message: "fix: staged only", stageAll: false }),
                v("POST", "thr_1/vcs/push", {}),
                v("POST", "thr_1/vcs/pr", { title: "PR", draft: true }),
                v("POST", "thr_1/vcs/commit-message", {}),
            ],
        );
        client.disconnect();
    });

    it("guards memory hydration, background thread switch, ghost children, stale snapshots, and reducer immutability", async () => {
        const { applyShellSnapshot: sh, applyThreadSnapshot: th, applyEventEnvelope: ev } = CR;
        const init = CR.createInitialHarnessClientState();
        const tEnv = (seq: number, e: C.HarnessEvent) => env(seq, e, "thr_1");
        let s = sh(init, mkShell());
        s = th(s, mkDetail({ turns: [mkTurn("turn_1", "thr_1", { state: "starting" })] }));
        const before = s;
        const failEv: C.HarnessEvent = {
            type: "turn.state_changed",
            threadId: "thr_1",
            turnId: "turn_1",
            state: "failed",
            error: "provider crashed",
        };
        const termEv: C.HarnessEvent = {
            type: "thread.terminated",
            threadId: "thr_1",
            path: "/a7k2m9/main",
            reason: "user closed",
        };
        s = ev(ev(s, tEnv(11, failEv)), tEnv(12, termEv));
        deq(
            [before.threads.thr_1.lifecycle, before.threadDetails.thr_1.turns[0].state],
            ["alive", "starting"],
        );
        const st1 = s.threads.thr_1;
        const turn1 = s.threadDetails.thr_1.turns[0];
        deq(
            [st1.lifecycle, st1.runState, turn1.state, turn1.error],
            ["terminated", "failed", "failed", "provider crashed"],
        );

        let rs = CR.setActiveThread(sh(init, mkShell({ seq: 10 })), "thr_1");
        rs = th(rs, mkDetail({ seq: 10, turns: [mkTurn("turn_1", "thr_1")] }));
        const newIt = mkItem("assistant_message", "item_new", { seq: 11, text: "Fresh" });
        rs = ev(rs, tEnv(11, { type: "item.appended", item: newIt }));
        rs = ev(
            rs,
            tEnv(12, {
                type: "turn.completed",
                turn: mkTurn("turn_1", "thr_1", { state: "completed" }),
            }),
        );
        const staleT = th(rs, mkDetail({ seq: 10, turns: [mkTurn("turn_1", "thr_1")], items: [] }));
        const std1 = staleT.threadDetails.thr_1;
        deq(
            [std1.seq, std1.turns[0].state, std1.items.length, staleT.threads.thr_1.runState],
            [12, "completed", 1, "completed"],
        );
        const staleS = sh(
            staleT,
            mkShell({ seq: 10, threads: [mkT("thr_1", { runState: "running" })] }),
        );
        deq([staleS.shellSeq, staleS.threads.thr_1.runState], [12, "completed"]);
        const resynced = sh(
            CR.markNeedsResync(staleS),
            mkShell({ seq: 8, threads: [mkT("thr_1", { runState: "idle" })] }),
        );
        deq(
            [resynced.shellSeq, resynced.needsResync, resynced.threads.thr_1.runState],
            [8, false, "idle"],
        );
        const rotated = th(staleT, mkDetail({ eventLogId: "log_v2", seq: 2 }));
        const rd1 = rotated.threadDetails.thr_1;
        deq([rd1.eventLogId, rd1.seq, rotated.needsResync], ["log_v2", 2, true]);

        const ghost = mkT("thr_ghost", {
            path: "/a7k2m9/main/ghost",
            parentThreadId: "thr_other",
            parentPath: "/a7k2m9/other",
            origin: "agent",
        });
        let gs = th(CR.setActiveThread(init, "thr_1"), mkDetail({ children: [ghost] }));
        ok(gs.threads.thr_ghost && !gs.shellHydrated);
        gs = sh(gs, mkShell({ threads: [mkT("thr_1")] }));
        deq(
            [gs.shellHydrated, gs.threads.thr_ghost, Boolean(gs.threads.thr_1)],
            [true, undefined, true],
        );

        const [m1, m2] = [
            mkMem("mem_1", { title: "Rule 1" }),
            mkMem("mem_2", { scope: "project", projectId: "proj_1", title: "Build cmd" }),
        ];
        const { client: mCli, sockets: mWs } = mkClient({
            fetch: async () => jsonResp({ memories: [m1, m2] }),
        });
        mCli.connect();
        handshake(mWs[0]);
        mWs[0].recv({ type: "shell_snapshot", snapshot: mkShell() });
        await mCli.refreshMemories();
        eq(Object.keys(mCli.getSnapshot().memories).length, 2);
        mWs[0].recv({
            type: "event_delta",
            events: [env(11, { type: "memory.deleted", memoryId: "mem_1" })],
        });
        eq(mCli.getSnapshot().memories.mem_1, undefined);
        eq(mCli.getSnapshot().memories.mem_2.title, "Build cmd");
        deq(Object.keys(CR.applyMemoriesSnapshot(mCli.getSnapshot(), [m1]).memories), ["mem_1"]);
        mCli.disconnect();

        const { client: sCli, sockets: sWs } = mkClient();
        const [t1, t2] = [
            mkT("thr_1"),
            mkT("thr_2", { path: "/a7k2m9/main/worker", title: "Worker" }),
        ];
        sCli.connect();
        handshake(sWs[0]);
        sWs[0].recv({ type: "shell_snapshot", snapshot: mkShell({ threads: [t1, t2] }) });
        sCli.selectThread("thr_1");
        sWs[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({ seq: 11, thread: t1, turns: [mkTurn("turn_1")] }),
        });
        sCli.selectThread("thr_2");
        sWs[0].recv({ type: "thread_snapshot", snapshot: mkDetail({ seq: 11, thread: t2 }) });
        const doneT1 = mkTurn("turn_1", "thr_1", { state: "completed", finishedAt: T0 });
        sWs[0].recv({
            type: "event_delta",
            events: [tEnv(20, { type: "turn.completed", turn: doneT1 })],
        });
        eq(sCli.getSnapshot().threads.thr_1.runState, "completed");
        ok(sCli.getSnapshot().threadDetails.thr_1);
        eq(sCli.getSnapshot().threadDetails.thr_1.seq, 11);
        const n = sWs[0].sent.length;
        sCli.selectThread("thr_1");
        deq(sWs[0].sent.slice(n), [
            { type: "unsubscribe_thread", threadId: "thr_2" },
            {
                type: "subscribe_thread",
                threadId: "thr_1",
                cursor: { eventLogId: "log_v1", seq: 11 },
            },
        ]);
        sCli.disconnect();
    });

    it("preserves inactive cached threads across background events, enforces LRU maxCachedThreads, prefetches without changing activeThreadId, and fetches single items", async () => {
        eq(CR.DEFAULT_THREAD_CACHE_TTL_MS, 30 * 60_000);
        eq(CR.DEFAULT_MAX_CACHED_THREADS, 24);

        const fetchCounts = new Map<string, number>();
        let releasePrefetch!: () => void;
        const t1 = mkT("thr_1", { title: "One" });
        const t2 = mkT("thr_2", { path: "/a7k2m9/two", title: "Two" });
        const t3 = mkT("thr_3", { path: "/a7k2m9/three", title: "Three" });
        const fullToolItem = mkItem("tool_call", "item_trunc", {
            seq: 15,
            callId: "call_trunc",
            toolName: "ds_bash_run",
            source: "bridge",
            input: { command: "cat big.log" },
            status: "completed",
            output: "full-untruncated-output",
        });

        const { client, sockets } = mkClient({
            maxCachedThreads: 2,
            fetch: async (url) => {
                fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
                if (url.endsWith("/api/threads/thr_3")) {
                    await new Promise<void>((r) => {
                        releasePrefetch = r;
                    });
                    return jsonResp(
                        mkDetail({
                            seq: 14,
                            thread: t3,
                            items: [
                                mkItem("user_message", "u3", { threadId: "thr_3", text: "Hi 3" }),
                            ],
                        }),
                    );
                }
                if (url.endsWith("/api/threads/thr_1/items/item_trunc")) {
                    return jsonResp({ item: fullToolItem });
                }
                if (url.endsWith("/api/threads/thr_1/items/item_raw")) {
                    return jsonResp(fullToolItem);
                }
                return jsonResp({}, 404, "not found");
            },
        });

        client.connect();
        handshake(sockets[0]);
        sockets[0].recv({ type: "shell_snapshot", snapshot: mkShell({ threads: [t1, t2, t3] }) });

        // Hydrate thr_1 and thr_2
        client.selectThread("thr_1");
        sockets[0].recv({ type: "thread_snapshot", snapshot: mkDetail({ seq: 11, thread: t1 }) });
        client.selectThread("thr_2");
        sockets[0].recv({ type: "thread_snapshot", snapshot: mkDetail({ seq: 12, thread: t2 }) });
        ok(client.getSnapshot().threadDetails.thr_1);
        ok(client.getSnapshot().threadDetails.thr_2);

        // Background shell events for inactive thr_1 must NOT evict threadDetails.thr_1
        sockets[0].recv({
            type: "event_delta",
            events: [
                env(
                    15,
                    { type: "thread.updated", thread: { ...t1, title: "One Updated" } },
                    "thr_1",
                ),
                env(
                    16,
                    {
                        type: "thread.usage_updated",
                        threadId: "thr_1",
                        totalTokens: 900,
                        latestInputTokens: 700,
                        latestOutputTokens: 200,
                    },
                    "thr_1",
                ),
            ],
        });
        eq(client.getSnapshot().threads.thr_1.title, "One Updated");
        eq(client.getSnapshot().threadDetails.thr_1?.seq, 11);

        // Switch back to thr_1 so thr_1 becomes MRU and thr_2 is LRU
        client.selectThread("thr_1");
        const sentCountBeforePrefetch = sockets[0].sent.length;

        // Concurrent prefetchThread("thr_3") calls deduplicate into a single HTTP GET and never steal activeThreadId or WS
        const pA = client.prefetchThread("thr_3");
        const pB = client.prefetchThread("thr_3");
        eq(client.getSnapshot().activeThreadId, "thr_1");
        releasePrefetch();
        await Promise.all([pA, pB]);

        eq(fetchCounts.get(`${BASE}/api/threads/thr_3`), 1);
        eq(client.getSnapshot().activeThreadId, "thr_1");
        eq(sockets[0].sent.length, sentCountBeforePrefetch);

        // LRU eviction (maxCachedThreads = 2): thr_2 (oldest inactive) was evicted; thr_1 (active) & thr_3 (prefetched) remain
        ok(client.getSnapshot().threadDetails.thr_1);
        ok(client.getSnapshot().threadDetails.thr_3);
        eq(client.getSnapshot().threadDetails.thr_3.seq, 14);
        eq(client.getSnapshot().threadDetails.thr_3.unsubscribed, true);
        eq(client.getSnapshot().threadDetails.thr_2, undefined);

        // Calling prefetchThread on an already-cached or active thread is a no-op
        await client.prefetchThread("thr_3");
        await client.prefetchThread("thr_1");
        eq(fetchCounts.get(`${BASE}/api/threads/thr_3`), 1);

        // Selecting prefetched thr_3 immediately subscribes with its prefetched cursor
        const sentBeforeSwitch = sockets[0].sent.length;
        client.selectThread("thr_3");
        deq(sockets[0].sent.slice(sentBeforeSwitch), [
            { type: "unsubscribe_thread", threadId: "thr_1" },
            {
                type: "subscribe_thread",
                threadId: "thr_3",
                cursor: { eventLogId: "log_v1", seq: 14 },
            },
        ]);

        // getThreadItem unwraps both { item } and direct StepItem payloads
        const fetchedWrapped = await client.getThreadItem("thr_1", "item_trunc");
        const fetchedDirect = await client.getThreadItem("thr_1", "item_raw");
        ok(
            fetchedWrapped.kind === "tool_call" &&
                fetchedWrapped.output === "full-untruncated-output",
        );
        ok(
            fetchedDirect.kind === "tool_call" &&
                fetchedDirect.output === "full-untruncated-output",
        );

        client.disconnect();
    });

    it("reduces Wave 2, usage/commands/instances, Wave 2B settings/bots, questions, and triggers/channels/plan", () => {
        const ids = (xs?: readonly { id: string }[]) => xs?.map((x) => x.id);
        const fav1: C.FavoriteModelRef = { driverInstanceId: "drv_native", model: "gpt-5" };
        const fav2: C.FavoriteModelRef = { driverInstanceId: "drv_claude", model: "sonnet-4" };
        const skill1: C.SlashCommandDescriptor = {
            name: "review",
            description: "Diff",
            source: "skill",
        };
        const cmd1: C.SlashCommandDescriptor = {
            name: "compact",
            description: "Compact",
            source: "harness",
        };
        const mkRule = (id: string, ov: Partial<C.PermissionRule>): C.PermissionRule => ({
            id,
            scope: "session",
            threadId: "thr_1",
            toolName: "ds_bash_run",
            action: "allow",
            label: id,
            createdAt: T0,
            ...ov,
        });
        const sessRule = mkRule("rule_s1", { pattern: "pnpm test*" });
        const projRule = mkRule("rule_p1", {
            scope: "project",
            threadId: undefined,
            projectId: "proj_1",
            toolName: "ds_file_edit",
        });
        const boundary: C.CapabilityBoundary = {
            executionMode: "devshell-strict",
            workspaceScope: "worktree-only",
            canSpawn: false,
            maxDepth: 1,
        };
        const thr1 = mkT("thr_1", { runState: "running", lastTurnId: "turn_active" });
        const thr2 = mkT("thr_2", { path: "/a7k2m9/other" });
        const init = CR.createInitialHarnessClientState();
        const shSnap = mkShell({
            threads: [thr1, thr2],
            pendingApprovals: [mkAppr("appr_1", "thr_1"), mkAppr("appr_2", "thr_2")],
            favoriteModels: [fav1],
            skills: [skill1],
        });
        let st = CR.applyShellSnapshot(init, shSnap);
        deq([st.favoriteModels, st.skills], [[fav1], [skill1]]);
        const dSnap = mkDetail({
            thread: thr1,
            turns: [mkTurn("turn_active"), mkTurn("turn_2", "thr_1", { state: "completed" })],
            queuedTurns: [mkTurn("turn_q0", "thr_1", { state: "queued", inputText: "Existing" })],
            items: [
                mkItem("user_message", "item_1", { turnId: "turn_active", text: "Keep" }),
                mkItem("assistant_message", "item_2", { turnId: "turn_2", text: "Drop" }),
            ],
            diffComments: [mkDC("dc_1", "v1")],
            permissionRules: [sessRule],
            availableCommands: [cmd1],
        });
        st = CR.applyThreadSnapshot(CR.setActiveThread(st, "thr_1"), dSnap);
        const td = () => st.threadDetails.thr_1;
        const app = (seq: number, ev: C.HarnessEvent, tid?: string, pid?: string) =>
            (st = CR.applyEventEnvelope(st, env(seq, ev, tid, "log_v1", pid)));
        let seq = 10;
        const step = (
            ev: C.HarnessEvent,
            check: () => void,
            tid: string | null = "thr_1",
            pid?: string,
        ) => {
            app(++seq, ev, tid ?? undefined, pid);
            check();
        };
        const q1Turn = mkTurn("turn_q1", "thr_1", { state: "queued", inputText: "Follow up" });
        const diffF: C.DiffFileRecord[] = [
            {
                path: "src/P.ts",
                status: "modified",
                additions: 20,
                deletions: 3,
                patch: "@@ -1 +1 @@",
            },
        ];
        const claudeD = mkDrv("drv_claude", "claude", {
            name: "Claude",
            caps: { steer: false, disableBuiltinTools: false },
            version: "2.1.0",
        });
        const rule2 = { ...sessRule, id: "rule_s2", pattern: "pnpm build" };
        const insts: C.InstanceStatusEntry[] = [
            {
                name: "local",
                ready: true,
                kind: "local",
                homeDirectory: "/home/dev",
                remoteAllowed: true,
            },
            { name: "gpu-box", ready: false, kind: "ssh" },
        ];
        const expires = "2026-01-01T00:05:00.000Z";
        step({ type: "turn.queued", turn: q1Turn }, () =>
            deq(
                [
                    td().queuedTurns.length,
                    st.threads.thr_1.runState,
                    st.threads.thr_1.lastTurnId,
                    CR.getTurnState(td(), "turn_q1"),
                    CR.getTurnState(td(), "missing"),
                    CR.getTurnState(undefined, "turn_q1"),
                ],
                [2, "running", "turn_active", "queued", undefined, undefined],
            ),
        );
        step(
            {
                type: "turn.dequeued",
                threadId: "thr_1",
                turnId: "turn_q1",
                reason: "edited",
                newInputText: "Edited",
            },
            () => eq(td().queuedTurns.find((t) => t.id === "turn_q1")?.inputText, "Edited"),
        );
        step(
            { type: "turn.dequeued", threadId: "thr_1", turnId: "turn_q0", reason: "cancelled" },
            () => deq(ids(td().queuedTurns), ["turn_q1"]),
        );
        step(
            { type: "turn.started", turn: { ...q1Turn, state: "running", inputText: "Edited" } },
            () => deq([td().queuedTurns.length, CR.getTurnState(td(), "turn_q1")], [0, "running"]),
        );
        step(
            {
                type: "thread.rolled_back",
                threadId: "thr_1",
                targetTurnId: "turn_active",
                removedTurnIds: ["turn_2", "turn_q1"],
                removedItemIds: ["item_2"],
            },
            () => deq([ids(td().turns), ids(td().items)], [["turn_active"], ["item_1"]]),
        );
        step({ type: "diff.updated", threadId: "thr_1", files: diffF }, () =>
            deq(td().diff, diffF),
        );
        step(
            { type: "diff.comment_resolved", threadId: "thr_1", commentId: "dc_1", resolved: true },
            () => eq(td().diffComments[0].resolved, true),
        );
        step(
            { type: "drivers.updated", drivers: [claudeD] },
            () => eq(st.drivers[0].config.id, "drv_claude"),
            null,
        );
        step(
            {
                type: "permissions.updated",
                threadId: "thr_1",
                approvalProfile: "workspace-auto",
                boundary,
                rules: [rule2],
            },
            () =>
                deq(
                    [
                        st.threads.thr_1.approvalProfile,
                        st.threads.thr_1.capabilityBoundary,
                        td().permissionRules,
                    ],
                    ["workspace-auto", boundary, [rule2]],
                ),
        );
        step(
            { type: "permissions.updated", projectId: "proj_1", rules: [projRule] },
            () => deq(st.projects.proj_1.approvalRules, [projRule]),
            null,
            "proj_1",
        );
        step(
            { type: "favorites.updated", favoriteModels: [fav2] },
            () => deq(st.favoriteModels, [fav2]),
            null,
        );
        step({ type: "thread.commands_updated", threadId: "thr_1", commands: [skill1] }, () =>
            deq(td().availableCommands, [skill1]),
        );
        step(
            { type: "instances.updated", instances: insts, controlConnected: false },
            () =>
                deq(
                    [st.controlConnected, st.instances.length, st.instances[0].homeDirectory],
                    [false, 2, "/home/dev"],
                ),
            null,
        );
        step(
            {
                type: "thread.usage_updated",
                threadId: "thr_1",
                contextWindow: 200_000,
                totalTokens: 12_500,
                latestInputTokens: 10_000,
                latestCachedTokens: 4_000,
                latestOutputTokens: 2_500,
                promptCacheExpiresAt: expires,
            },
            () => {
                const u = st.threads.thr_1;
                deq(
                    [u.contextWindow, u.totalTokens, u.latestCachedTokens, u.promptCacheExpiresAt],
                    [200_000, 12_500, 4_000, expires],
                );
            },
        );
        step({ type: "thread.deleted", threadId: "thr_1" }, () => {
            deq(
                [st.threads.thr_1, td(), st.pendingApprovals.appr_1, st.activeThreadId],
                [undefined, undefined, undefined, undefined],
            );
            ok(st.threads.thr_2 && st.pendingApprovals.appr_2);
        });

        // Enhanced projection fields: hasMoreItems, oldestItemSeq, preparedCompactionReady, prependOlderThreadItems dedupe
        const uMsg = (id: string, s: number) =>
            mkItem("user_message", id, { seq: s, text: `msg-${s}` });
        const enh = CR.applyThreadSnapshot(
            CR.applyShellSnapshot(init, mkShell({ seq: 10 })),
            mkDetail({
                seq: 20,
                items: [uMsg("it_2", 12), uMsg("it_3", 13)],
                hasMoreItems: true,
                oldestItemSeq: 12,
                preparedCompactionReady: true,
            }),
        );
        const eD = enh.threadDetails.thr_1!;
        deq([eD.hasMoreItems, eD.oldestItemSeq, eD.preparedCompactionReady], [true, 12, true]);
        const prep = CR.prependOlderThreadItems(
            enh,
            "thr_1",
            [uMsg("it_0", 8), uMsg("it_2", 12)],
            false,
            8,
        );
        const pD = prep.threadDetails.thr_1!;
        deq(
            [ids(pD.items), pD.hasMoreItems, pD.oldestItemSeq],
            [["it_0", "it_2", "it_3"], false, 8],
        );
        eq(CR.prependOlderThreadItems(enh, "missing", [uMsg("it_x", 1)], false), enh);

        // Wave 2B: globalSettings, bots, botAdapters, toolSurfaceStats
        const adapter: C.BotAdapterDescriptor = {
            kind: "telegram",
            label: "Telegram",
            description: "TG",
            implemented: true,
            supportsInbound: true,
            supportsOutbound: true,
            supportsApprovals: true,
            configFields: [{ key: "botToken", label: "Bot Token", secret: true, required: true }],
        };
        const bot1: C.BotStatusEntry = {
            config: {
                id: "bot_1",
                name: "Ops Telegram",
                kind: "telegram",
                enabled: true,
                defaultProjectId: "proj_1",
                eventSubscriptions: ["turn.completed"],
                createdAt: T0,
                updatedAt: T0,
            },
            status: "running",
            connected: true,
            messagesIn: 3,
            messagesOut: 5,
        };
        const partG = {
            defaultWorktree: true,
            chatWidth: "wide",
            updatedAt: "2026-01-02T00:00:00.000Z",
        };
        let wb = CR.applyShellSnapshot(
            init,
            mkShell({
                seq: 20,
                globalSettings: partG as unknown as C.GlobalSettings,
                bots: [bot1],
                botAdapters: [adapter],
            }),
        );
        deq(wb.globalSettings, { ...DEFAULT_GLOBAL_SETTINGS, ...partG });
        deq([wb.bots, wb.botAdapters], [[bot1], [adapter]]);
        const fb = CR.applyShellSnapshot(init, mkShell({ seq: 5 }));
        deq([fb.globalSettings, fb.bots, fb.botAdapters], [DEFAULT_GLOBAL_SETTINGS, [], []]);
        const updG: C.GlobalSettings = {
            ...DEFAULT_GLOBAL_SETTINGS,
            toolDiscoveryMode: "eager",
            diffLayout: "split",
            autoCompactThresholdPct: 85,
            updatedAt: "2026-01-03T00:00:00.000Z",
        };
        wb = CR.applyEventEnvelope(wb, env(21, { type: "settings.updated", settings: updG }));
        deq(wb.globalSettings, updG);
        const stopB: C.BotStatusEntry = {
            ...bot1,
            config: { ...bot1.config, enabled: false },
            status: "stopped",
            connected: false,
        };
        wb = CR.applyEventEnvelope(wb, env(22, { type: "bots.updated", bots: [stopB] }));
        deq(wb.bots, [stopB]);
        const stats: C.ThreadToolSurfaceStats = {
            directCount: 6,
            searchableCount: 24,
            exposureMode: "deferred",
            devshellEnabled: true,
        };
        wb = CR.applyThreadSnapshot(wb, mkDetail({ seq: 22, toolSurfaceStats: stats }));
        deq(wb.threadDetails.thr_1?.toolSurfaceStats, stats);
        wb = CR.applyThreadSnapshot(wb, mkDetail({ seq: 23, thread: mkT("thr_2") }));
        eq(wb.threadDetails.thr_2?.toolSurfaceStats, undefined);

        // Questions, triggers, channel bindings, plan steps, and 512KB capped output delta
        const q1: C.UserQuestionRecord = {
            id: "q_1",
            threadId: "thr_1",
            turnId: "turn_1",
            source: "driver",
            header: "DB",
            prompt: "Target DB?",
            options: [
                { id: "pg", label: "PostgreSQL" },
                { id: "sqlite", label: "SQLite" },
            ],
            allowFreeText: true,
            status: "pending",
            createdAt: T0,
        };
        const q2: C.UserQuestionRecord = { ...q1, id: "q_2", turnId: "turn_2", prompt: "Confirm?" };
        const trg1: C.TriggerRecord = {
            id: "trg_1",
            threadId: "thr_1",
            label: "Nightly CI",
            enabled: true,
            once: false,
            match: "any",
            matchers: [{ kind: "timer", cron: "0 2 * * *" }],
            deliveryMode: "followUp",
            contextMode: "shared",
            prompt: "Check CI",
            triggerCount: 0,
            createdAt: T0,
            updatedAt: T0,
        };
        const bnd1: C.SessionChannelBinding = {
            id: "bnd_1",
            threadId: "thr_1",
            channelId: "ch_tg",
            label: "Ops TG",
            targetChatId: "12345",
            inboundEnabled: true,
            outboundEnabled: true,
            replyMode: "fallback",
            createdAt: T0,
            updatedAt: T0,
        };
        const stp = (s2: C.ThreadPlanStep["status"]): C.ThreadPlanStep[] => [
            { id: "s1", title: "Inspect", status: "done" },
            { id: "s2", title: "Wire", status: s2 },
        ];
        const tcStream = mkItem("tool_call", "tc_s", {
            seq: 1,
            callId: "c_s",
            toolName: "ds_bash_run",
            source: "bridge",
            input: { command: "pnpm test" },
            status: "running",
        });
        let qt = CR.applyShellSnapshot(
            init,
            mkShell({ pendingQuestions: [q1], triggers: [trg1], channelBindings: [bnd1] }),
        );
        qt = CR.applyThreadSnapshot(
            CR.setActiveThread(qt, "thr_1"),
            mkDetail({
                pendingQuestions: [q1],
                triggers: [trg1],
                channelBindings: [bnd1],
                planSteps: stp("in_progress"),
                items: [tcStream],
            }),
        );
        const qApp = (e: C.StoredEventEnvelope) => (qt = CR.applyEventEnvelope(qt, e));
        const qt1 = () => qt.threadDetails.thr_1;
        qApp(env(11, { type: "question.requested", question: q2 }, "thr_1"));
        deq(ids(qt.pendingQuestions), ["q_1", "q_2"]);
        const q1Ans = { ...q1, status: "answered" as const, selectedOptionIds: ["pg"] };
        qApp(env(12, { type: "question.resolved", question: q1Ans }, "thr_1"));
        deq([ids(qt.pendingQuestions), ids(qt1()?.pendingQuestions)], [["q_2"], ["q_2"]]);
        qApp(dEv(13, "tc_s", "output", "line 1\n"));
        qApp(dEv(14, "tc_s", "output", "line 2\n"));
        const sIt = qt1()?.items[0];
        ok(
            sIt?.kind === "tool_call" &&
                sIt.output === "line 1\nline 2\n" &&
                sIt.toolName === "ds_bash_run",
        );
        qApp(dEv(15, "tc_s", "output", "x".repeat(600 * 1024) + "TAIL_MARKER"));
        const capIt = qt1()?.items[0];
        ok(
            capIt?.kind === "tool_call" &&
                (capIt.output?.length ?? 0) <= 512 * 1024 &&
                capIt.output?.endsWith("TAIL_MARKER"),
        );
        const trgs2 = [trg1, { ...trg1, id: "trg_2" }];
        qApp(env(16, { type: "triggers.updated", threadId: "thr_1", triggers: trgs2 }, "thr_1"));
        deq([qt.triggers.length, qt1()?.triggers.length], [2, 2]);
        qApp(
            env(17, { type: "channel_bindings.updated", threadId: "thr_1", bindings: [] }, "thr_1"),
        );
        deq([qt.channelBindings.length, qt1()?.channelBindings.length], [0, 0]);
        const steps2 = stp("done");
        qApp(env(18, { type: "thread.plan_updated", threadId: "thr_1", steps: steps2 }, "thr_1"));
        deq([qt1()?.planSteps, qt.threads.thr_1?.planSteps], [steps2, steps2]);
    });

    it("Iter-C1: guards pre-snapshot seq, cascades project.deleted, updates tokens, aborts terminated threads, and cancels stale refreshMemories", async () => {
        let nFetch = 0;
        let releaseSlow!: () => void;
        const { client, sockets } = mkClient({
            token: "tok-c1",
            fetch: async () => {
                nFetch += 1;
                if (nFetch === 1) {
                    await new Promise<void>((r) => (releaseSlow = r));
                    return jsonResp({ memories: [mkMem("mem_stale")] });
                }
                return jsonResp({ memories: [mkMem("mem_fresh")] });
            },
        });
        eq(
            client.deriveTerminalUrl("thr_1"),
            "ws://127.0.0.1:4310/terminal?token=tok-c1&threadId=thr_1",
        );
        client.connect();
        handshake(sockets[0], "log_c1", 5);
        const send = (seq: number, ev: C.HarnessEvent, tid?: string, pid?: string) =>
            sockets[0].recv({ type: "event_delta", events: [env(seq, ev, tid, "log_c1", pid)] });
        const tSend = (seq: number, ev: C.HarnessEvent) => send(seq, ev, "thr_1");
        send(99, { type: "instances.updated", instances: [], controlConnected: false });
        deq([client.getSnapshot().shellHydrated, client.getSnapshot().shellSeq], [false, 0]);
        const runT = mkT("thr_1", { runState: "running" });
        sockets[0].recv({
            type: "shell_snapshot",
            snapshot: mkShell({
                eventLogId: "log_c1",
                seq: 10,
                threads: [runT],
                pendingApprovals: [mkAppr("apr_1", "thr_1")],
            }),
        });
        client.selectThread("thr_1");
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({
                eventLogId: "log_c1",
                seq: 10,
                thread: runT,
                queuedTurns: [mkTurn("q_1", "thr_1", { state: "queued" })],
                diffComments: [mkDC("c_1", "v1", { filePath: "a.ts", line: 1 })],
            }),
        });
        tSend(11, {
            type: "diff.comment_updated",
            threadId: "thr_1",
            commentId: "c_1",
            body: "v2",
        });
        eq(client.getSnapshot().threadDetails.thr_1?.diffComments[0]?.body, "v2");
        tSend(12, { type: "diff.comment_deleted", threadId: "thr_1", commentId: "c_1" });
        eq(client.getSnapshot().threadDetails.thr_1?.diffComments.length, 0);
        const usage = { inputTokens: 200, outputTokens: 50, cachedTokens: 40 };
        const doneT = mkTurn("turn_1", "thr_1", {
            state: "completed",
            tokenUsage: usage,
            finishedAt: T0,
        });
        tSend(13, { type: "turn.completed", turn: doneT });
        const t1 = client.getSnapshot().threads.thr_1;
        deq([t1?.totalTokens, t1?.latestInputTokens], [250, 200]);
        tSend(14, { type: "turn.started", turn: mkTurn("turn_2", "thr_1") });
        tSend(15, { type: "thread.terminated", threadId: "thr_1", path: "/a7k2m9/main" });
        eq(client.getSnapshot().threads.thr_1?.runState, "aborted");
        eq(client.getSnapshot().threadDetails.thr_1?.queuedTurns.length, 0);
        send(16, { type: "project.deleted", projectId: "proj_1" }, undefined, "proj_1");
        const sn = client.getSnapshot();
        deq(
            [
                Object.keys(sn.projects).length,
                sn.threads.thr_1,
                sn.threadDetails.thr_1,
                sn.activeThreadId,
                Object.keys(sn.sessions).length,
                Object.keys(sn.pendingApprovals).length,
            ],
            [0, undefined, undefined, undefined, 0, 0],
        );
        const [pSlow, pFast] = [client.refreshMemories(), client.refreshMemories()];
        await pFast;
        deq(Object.keys(client.getSnapshot().memories), ["mem_fresh"]);
        releaseSlow();
        await pSlow;
        deq(Object.keys(client.getSnapshot().memories), ["mem_fresh"]);
        client.resync();
        eq(client.getSnapshot().needsResync, true);
        client.disconnect();
    });

    it("serializes Wave 1A, Wave 2, Wave 2B, question, trigger, channel, and bot commands cleanly", async () => {
        const { client: c, sockets } = mkClient({ token: "tok_cmd" });
        c.connect();
        handshake(sockets[0]);
        const botIn = {
            name: "Webhook Relay",
            kind: "webhook" as const,
            enabled: true,
            defaultProjectId: "proj_1",
            outboundUrl: "https://hooks.example.test/harness",
            eventSubscriptions: ["turn.completed" as const, "turn.failed" as const],
        };
        const att1 = { id: "att_1", name: "screen.png", mimeType: "image/png", size: 12 };
        const gpuEnv = [{ instance: "gpu-box", workspace: "/srv/ml", label: "GPU" }];
        const stgEnv = [{ instance: "staging", workspace: "/opt/app", label: "Staging" }];
        const ps = [
            c.updateThread({
                threadId: "thr_1",
                title: "Renamed",
                pinned: true,
                approvalProfile: "workspace-auto",
                reasoningEffort: "high",
            }),
            c.deleteThread("thr_1"),
            c.cancelQueuedTurn("thr_1", "turn_q1"),
            c.editQueuedTurn("thr_1", "turn_q2", "Updated text"),
            c.compactThread("thr_1"),
            c.refreshDiff("thr_1"),
            c.resolveDiffComment("thr_1", "dc_1", true),
            c.probeDrivers("drv_native"),
            c.probeDrivers(),
            c.toggleFavoriteModel("drv_native", "gpt-5"),
            c.upsertPermissionRule({
                scope: "session",
                threadId: "thr_1",
                toolName: "ds_bash_run",
                pattern: "pnpm test*",
                action: "allow",
            }),
            c.deletePermissionRule({ ruleId: "rule_1", projectId: "proj_1" }),
            c.resolveApproval("appr_1", "approve_rule", "safe", {
                rulePattern: "pnpm *",
                ruleLabel: "Allow pnpm",
            }),
            c.resolveApproval({
                approvalId: "appr_2",
                decision: "approve_project_rule",
                rulePattern: "git status",
                ruleLabel: "Allow git status",
            }),
            c.sendMessage({
                threadId: "thr_1",
                message: "Check image",
                approvalProfile: "supervised",
                reasoningEffort: "medium",
                attachments: [att1],
            }),
            c.createThread({
                projectId: "proj_1",
                approvalProfile: "plan",
                reasoningEffort: "high",
                isBot: true,
                botPersona: { name: "Ops Bot", enabled: true },
            }),
            c.createProject({
                name: "Proj",
                target: { instance: "local", path: "/repo" },
                defaultApprovalProfile: "supervised",
                defaultReasoningEffort: "medium",
                worktreeBaseRef: "main",
                attachedEnvironments: gpuEnv,
            }),
            c.updateProject({
                projectId: "proj_1",
                defaultModel: "gpt-5",
                defaultApprovalProfile: "workspace-auto",
                attachedEnvironments: stgEnv,
            }),
            c.refreshDriverUsage("drv_codex"),
            c.refreshDriverModels("drv_claude"),
            c.openScratchProject("local"),
            c.initGitProject({ name: "my-repo", instance: "local", parentDir: "/workspace" }),
            c.cloneGitProject({
                url: "https://example.com/repo.git",
                instance: "local",
                parentDir: "/workspace",
                name: "cloned-repo",
            }),
            c.moveThreadProject("thr_1", "proj_2"),
            c.forkThread("thr_1", "Forked"),
            c.clearThread("thr_1"),
            c.switchBranch("thr_1", "feat/x", { create: true, baseRef: "main" }),
            c.updateGlobalSettings({
                toolDiscoveryMode: "eager",
                strictKeepWebSearch: false,
                diffLayout: "split",
            }),
            c.resetGlobalSettings(),
            c.upsertBot(botIn),
            c.deleteBot("bot_1"),
            c.setBotEnabled("bot_1", false),
            c.testBot("bot_1"),
            c.answerQuestion("q_1", { selectedOptionIds: ["pg"], answer: "Use Postgres 16" }),
            c.upsertTrigger({
                threadId: "thr_1",
                label: "Watch build",
                matchers: [{ kind: "timer", afterMs: 5000 }],
            }),
            c.setTriggerEnabled("trg_1", false),
            c.fireTrigger("trg_1", { manual: true }),
            c.deleteTrigger("trg_1"),
            c.upsertChannelBinding({
                threadId: "thr_1",
                channelId: "ch_tg",
                replyMode: "explicit_only",
            }),
            c.deleteChannelBinding("bnd_1"),
            c.updateThread({ threadId: "thr_1", isBot: false, botPersona: null }),
            c.forkThread("thr_1", { fromTurnId: "turn_2", sideChat: true, title: "Side" }),
            c.rollbackThread("thr_1", "turn_2", { restoreFiles: false }),
            c.rollbackThread("thr_1", "turn_2"),
            c.editAndResend({
                threadId: "thr_1",
                turnId: "turn_1",
                message: "Updated prompt",
                restoreFiles: true,
            }),
            c.settleThread("thr_1"),
            c.settleThread("thr_1", true),
            c.regenerateTitle("thr_1"),
        ];
        const frames = cmds(sockets[0]);
        const expectedTypes = (
            "thread.update,thread.delete,thread.cancel_queued_turn,thread.edit_queued_turn,thread.compact,diff.refresh,diff.resolve_comment," +
            "driver.probe,driver.probe,favorites.toggle,permission.upsert_rule,permission.delete_rule,approval.resolve,approval.resolve," +
            "thread.send,thread.create,project.create,project.update,driver.refresh_usage,driver.refresh_models,project.open_scratch," +
            "project.init_git,project.clone_git,thread.move_project,thread.fork,thread.clear,vcs.switch_branch,settings.update,settings.reset," +
            "bot.upsert,bot.delete,bot.set_enabled,bot.test,question.answer,trigger.upsert,trigger.set_enabled,trigger.fire,trigger.delete," +
            "channel_binding.upsert,channel_binding.delete,thread.update,thread.fork,thread.rollback,thread.rollback,thread.edit_and_resend," +
            "thread.settle,thread.settle,thread.regenerate_title"
        ).split(",");
        deq(
            frames.map((f) => f.command.type),
            expectedTypes,
        );
        const checks: [number, Record<string, unknown>][] = [
            [
                12,
                {
                    type: "approval.resolve",
                    approvalId: "appr_1",
                    decision: "approve_rule",
                    reason: "safe",
                    rulePattern: "pnpm *",
                    ruleLabel: "Allow pnpm",
                },
            ],
            [
                13,
                {
                    type: "approval.resolve",
                    approvalId: "appr_2",
                    decision: "approve_project_rule",
                    rulePattern: "git status",
                    ruleLabel: "Allow git status",
                },
            ],
            [24, { type: "thread.fork", threadId: "thr_1", title: "Forked" }],
            [
                33,
                {
                    type: "question.answer",
                    questionId: "q_1",
                    selectedOptionIds: ["pg"],
                    answer: "Use Postgres 16",
                },
            ],
            [35, { type: "trigger.set_enabled", triggerId: "trg_1", enabled: false }],
            [36, { type: "trigger.fire", triggerId: "trg_1", payload: { manual: true } }],
            [37, { type: "trigger.delete", triggerId: "trg_1" }],
            [39, { type: "channel_binding.delete", bindingId: "bnd_1" }],
            [
                41,
                {
                    type: "thread.fork",
                    threadId: "thr_1",
                    fromTurnId: "turn_2",
                    sideChat: true,
                    title: "Side",
                },
            ],
            [
                42,
                {
                    type: "thread.rollback",
                    threadId: "thr_1",
                    turnId: "turn_2",
                    restoreFiles: false,
                },
            ],
            [43, { type: "thread.rollback", threadId: "thr_1", turnId: "turn_2" }],
            [
                44,
                {
                    type: "thread.edit_and_resend",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    message: "Updated prompt",
                    restoreFiles: true,
                },
            ],
            [45, { type: "thread.settle", threadId: "thr_1" }],
            [46, { type: "thread.settle", threadId: "thr_1", unsettle: true }],
            [47, { type: "thread.regenerate_title", threadId: "thr_1" }],
        ];
        for (const [i, exp] of checks) deq(frames[i].command, exp);
        const [bc, bu] = [frames[15].command, frames[40].command];
        ok(bc.type === "thread.create" && bc.isBot === true && bc.botPersona?.name === "Ops Bot");
        ok(bu.type === "thread.update" && bu.isBot === false && bu.botPersona === null);
        ackAll(sockets[0], frames);
        await Promise.all(ps);
        c.disconnect();
    });

    it("DevShellTransport dispatches snapshot before catch-up event_delta for subscribeShell and subscribeThread", async () => {
        class PairedChan extends ChannelBase {
            #peer?: FakeBinWs;
            attach = (p: FakeBinWs) => (this.#peer = p);
            deliver = (d: Uint8Array) => this.emitData(d);
            async write(d: Uint8Array) {
                if (this.closed) throw new Error("Server channel closed");
                const c = Uint8Array.from(d);
                queueMicrotask(() => this.#peer?.recvBin(c));
            }
            close(e?: Error) {
                this.finish(e);
                this.#peer?.closeFromServer();
            }
        }
        class FakeBinWs implements WebSocketClientLike {
            binaryType = "arraybuffer";
            readyState = 0;
            #ls = new Map<string, Set<(...a: unknown[]) => void>>();
            constructor(private ch: PairedChan) {
                ch.attach(this);
                queueMicrotask(() => {
                    if (this.readyState !== 0) return;
                    this.readyState = 1;
                    this.#fire("open");
                });
            }
            send(d: ArrayBufferView | ArrayBuffer) {
                const b =
                    d instanceof ArrayBuffer
                        ? new Uint8Array(d)
                        : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
                const c = Uint8Array.from(b);
                queueMicrotask(() => this.ch.deliver(c));
            }
            recvBin(b: Uint8Array) {
                if (this.readyState === 1)
                    this.#fire("message", { data: Uint8Array.from(b).buffer });
            }
            close(code = 1000, reason = "") {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.ch.close();
                this.#fire("close", { code, reason });
            }
            closeFromServer() {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.#fire("close", { code: 1000, reason: "" });
            }
            addEventListener(t: string, l: (...a: never[]) => void) {
                const s = this.#ls.get(t) ?? new Set();
                s.add(l as (...a: unknown[]) => void);
                this.#ls.set(t, s);
            }
            removeEventListener(t: string, l: (...a: never[]) => void) {
                this.#ls.get(t)?.delete(l as (...a: unknown[]) => void);
            }
            #fire(t: string, ...a: unknown[]) {
                for (const l of [...(this.#ls.get(t) ?? [])]) l(...a);
            }
        }
        const ep = new Endpoint({ host: CR.HARNESS_RPC_SERVER_HOST });
        const rpc = new Rpc(ep.bind(CR.HARNESS_RPC_PORT));
        rpc.handle("hello", async () => ({
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
            eventLogId: "log_v1",
            latestSeq: 12,
        }));
        const instEv = (seq: number, name: string, ready: boolean, kind?: "local") =>
            env(seq, {
                type: "instances.updated",
                instances: [{ name, ready, ...(kind ? { kind } : {}) }],
                controlConnected: ready,
            });
        rpc.handle("subscribeShell", async () => ({
            snapshot: mkShell({ seq: 10 }),
            events: [instEv(10, "stale", false), instEv(11, "local", true, "local")],
        }));
        const cmdDesc = {
            name: "compact",
            description: "Compact",
            source: "harness" as const,
            scope: "harness" as const,
        };
        const cmdEv = (seq: number, commands: C.SlashCommandDescriptor[]) =>
            env(seq, { type: "thread.commands_updated", threadId: "thr_1", commands }, "thr_1");
        rpc.handle("subscribeThread", async () => ({
            snapshot: mkDetail({ seq: 10 }),
            events: [cmdEv(9, []), cmdEv(12, [cmdDesc])],
        }));
        const got: C.WsServerMessage[] = [];
        const transport = new CR.DevShellTransport({
            url: "ws://127.0.0.1:4310/rpc",
            getActiveThreadSubscription: () => ({ threadId: "thr_1" }),
            webSocketFactory: () => {
                const ch = new PairedChan();
                void ep.accept(ch);
                return new FakeBinWs(ch) as unknown as WebSocketClientLike;
            },
            onMessage: (m) => got.push(m),
        });
        try {
            transport.connect();
            for (let i = 0; i < 40 && got.length < 5; i += 1) await sleep(10);
            const idx = (pred: (m: C.WsServerMessage) => boolean) => got.findIndex(pred);
            const sSnap = idx((m) => m.type === "shell_snapshot");
            const sDelta = idx(
                (m) => m.type === "event_delta" && m.events.some((e) => e.seq === 11),
            );
            const tSnap = idx((m) => m.type === "thread_snapshot");
            const tDelta = idx(
                (m) => m.type === "event_delta" && m.events.some((e) => e.seq === 12),
            );
            ok(sSnap >= 0 && sDelta > sSnap && tSnap >= 0 && tDelta > tSnap);
            const [sd, td] = [got[sDelta], got[tDelta]];
            ok(sd.type === "event_delta" && td.type === "event_delta");
            deq([sd.events.map((e) => e.seq), td.events.map((e) => e.seq)], [[11], [12]]);
        } finally {
            transport.disconnect();
            rpc.close();
            ep.close();
        }
    });

    it("prevents silent item/snapshot loss when live shell events arrive during cached thread re-subscribe", async () => {
        // 1. DevShell RPC transport: replay race & snapshot fallback race
        class PairedChan extends ChannelBase {
            #peer?: FakeBinWs;
            attach = (p: FakeBinWs) => (this.#peer = p);
            deliver = (d: Uint8Array) => this.emitData(d);
            async write(d: Uint8Array) {
                if (this.closed) throw new Error("Server channel closed");
                const c = Uint8Array.from(d);
                queueMicrotask(() => this.#peer?.recvBin(c));
            }
            close(e?: Error) {
                this.finish(e);
                this.#peer?.closeFromServer();
            }
        }
        class FakeBinWs implements WebSocketClientLike {
            binaryType = "arraybuffer";
            readyState = 0;
            #ls = new Map<string, Set<(...a: unknown[]) => void>>();
            constructor(private ch: PairedChan) {
                ch.attach(this);
                queueMicrotask(() => {
                    if (this.readyState !== 0) return;
                    this.readyState = 1;
                    this.#fire("open");
                });
            }
            send(d: ArrayBufferView | ArrayBuffer) {
                const b =
                    d instanceof ArrayBuffer
                        ? new Uint8Array(d)
                        : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
                const c = Uint8Array.from(b);
                queueMicrotask(() => this.ch.deliver(c));
            }
            recvBin(b: Uint8Array) {
                if (this.readyState === 1)
                    this.#fire("message", { data: Uint8Array.from(b).buffer });
            }
            close(code = 1000, reason = "") {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.ch.close();
                this.#fire("close", { code, reason });
            }
            closeFromServer() {
                if (this.readyState === 3) return;
                this.readyState = 3;
                this.#fire("close", { code: 1000, reason: "" });
            }
            addEventListener(t: string, l: (...a: never[]) => void) {
                const s = this.#ls.get(t) ?? new Set();
                s.add(l as (...a: unknown[]) => void);
                this.#ls.set(t, s);
            }
            removeEventListener(t: string, l: (...a: never[]) => void) {
                this.#ls.get(t)?.delete(l as (...a: unknown[]) => void);
            }
            #fire(t: string, ...a: unknown[]) {
                for (const l of [...(this.#ls.get(t) ?? [])]) l(...a);
            }
        }

        const thrA = mkT("thr_a", { title: "Thread A" });
        const thrB = mkT("thr_b", { path: "/a7k2m9/b", title: "Thread B" });
        const thrC = mkT("thr_c", { path: "/a7k2m9/c", title: "Thread C" });
        const thrD = mkT("thr_d", { path: "/a7k2m9/d", title: "Thread D" });

        const ep = new Endpoint({ host: CR.HARNESS_RPC_SERVER_HOST });
        const port = ep.bind(CR.HARNESS_RPC_PORT);
        const rpc = new Rpc(port);
        let eventSender: Event | undefined;
        let subCountA = 0;
        let subCountC = 0;
        let subCountD = 0;
        let releaseReplayA!: () => void;
        let releaseSnapC!: () => void;
        let releaseStaleD!: () => void;
        const waitFor = async (pred: () => boolean) => {
            for (let i = 0; i < 100 && !pred(); i += 1) await sleep(5);
            ok(pred(), "Timed out waiting for condition");
        };

        rpc.handle("hello", (_p, ctx) => {
            eventSender?.close();
            const conn = ctx.incoming
                ? port.connectIncoming(ctx.peer.host, CR.HARNESS_RPC_PORT, port.local, ctx.incoming)
                : port.connect(ctx.peer.host, CR.HARNESS_RPC_PORT);
            eventSender = new Event(conn);
            return {
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                serverVersion: "0.1.0",
                eventLogId: "log_v1",
                latestSeq: 100,
            };
        });
        rpc.handle("subscribeShell", async () => ({
            snapshot: mkShell({ seq: 100, threads: [thrA, thrB, thrC, thrD] }),
        }));
        rpc.handle("unsubscribeThread", async () => ({ ok: true }));
        rpc.handle("subscribeThread", async (payload) => {
            const tid = (payload as { threadId: string }).threadId;
            if (tid === "thr_a") {
                subCountA += 1;
                if (subCountA === 1) {
                    return { snapshot: mkDetail({ seq: 100, thread: thrA, items: [] }) };
                }
                await new Promise<void>((r) => {
                    releaseReplayA = r;
                });
                const msg102 = mkItem("assistant_message", "msg_102", {
                    threadId: "thr_a",
                    seq: 102,
                    text: "Hello",
                    streaming: true,
                });
                return {
                    events: [
                        env(102, { type: "item.appended", item: msg102 }, "thr_a"),
                        env(
                            103,
                            {
                                type: "item.delta",
                                threadId: "thr_a",
                                turnId: "turn_1",
                                itemId: "msg_102",
                                field: "text",
                                delta: " world",
                                streaming: false,
                            },
                            "thr_a",
                        ),
                    ],
                };
            }
            if (tid === "thr_c") {
                subCountC += 1;
                if (subCountC === 1) {
                    return { snapshot: mkDetail({ seq: 100, thread: thrC, items: [] }) };
                }
                await new Promise<void>((r) => {
                    releaseSnapC = r;
                });
                const snapItem = mkItem("assistant_message", "msg_c_104", {
                    threadId: "thr_c",
                    seq: 104,
                    text: "Snapshot recovered",
                });
                return {
                    snapshot: mkDetail({ seq: 104, thread: thrC, items: [snapItem] }),
                };
            }
            if (tid === "thr_d") {
                subCountD += 1;
                if (subCountD === 1) {
                    return { snapshot: mkDetail({ seq: 100, thread: thrD, items: [] }) };
                }
                await new Promise<void>((r) => {
                    releaseStaleD = r;
                });
                const catchupItem = mkItem("assistant_message", "msg_d_109", {
                    threadId: "thr_d",
                    seq: 109,
                    text: "Catchup after stale snapshot",
                });
                return {
                    snapshot: mkDetail({ seq: 98, thread: thrD, items: [] }),
                    events: [env(109, { type: "item.appended", item: catchupItem }, "thr_d")],
                };
            }
            return { snapshot: mkDetail({ seq: 100, thread: thrB, items: [] }) };
        });

        const client = new CR.HarnessClient({
            baseUrl: BASE,
            transportMode: "devshell-rpc",
            rpcWebSocketFactory: () => {
                const ch = new PairedChan();
                void ep.accept(ch);
                return new FakeBinWs(ch) as unknown as WebSocketClientLike;
            },
        });

        try {
            client.connect();
            await waitFor(() => client.getSnapshot().shellHydrated);

            // Hydrate thr_a, thr_c, and thr_d at seq=100, then switch to thr_b so all are cached with unsubscribed=true
            client.selectThread("thr_a");
            await waitFor(() => client.getSnapshot().threadDetails.thr_a?.seq === 100);
            client.selectThread("thr_c");
            await waitFor(() => client.getSnapshot().threadDetails.thr_c?.seq === 100);
            client.selectThread("thr_d");
            await waitFor(() => client.getSnapshot().threadDetails.thr_d?.seq === 100);
            client.selectThread("thr_b");
            await waitFor(() => client.getSnapshot().threadDetails.thr_b?.seq === 100);
            eq(client.getSnapshot().threadDetails.thr_a?.unsubscribed, true);
            eq(client.getSnapshot().threadDetails.thr_c?.unsubscribed, true);
            eq(client.getSnapshot().threadDetails.thr_d?.unsubscribed, true);

            // Race 1 (replay): selectThread("thr_a") -> live shell event seq=105 arrives before subscribeThread resolves
            client.selectThread("thr_a");
            await waitFor(() => subCountA === 2);
            eq(client.getSnapshot().threadDetails.thr_a?.unsubscribed, true);

            await eventSender!.send("event_delta", {
                events: [
                    env(
                        105,
                        { type: "thread.updated", thread: { ...thrA, title: "Thread A Live 105" } },
                        "thr_a",
                    ),
                ],
            });
            await waitFor(() => client.getSnapshot().shellSeq === 105);
            eq(client.getSnapshot().threads.thr_a?.title, "Thread A Live 105");
            // Detail seq must NOT advance to 105 while subscribeThread is still in flight
            eq(client.getSnapshot().threadDetails.thr_a?.seq, 100);
            eq(client.getSnapshot().threadDetails.thr_a?.unsubscribed, true);

            // Now resolve subscribeThread with replayed item.appended(102) & item.delta(103)
            releaseReplayA();
            await waitFor(() => client.getSnapshot().threadDetails.thr_a?.seq === 103);
            const detA = client.getSnapshot().threadDetails.thr_a!;
            eq(detA.unsubscribed, undefined);
            eq(detA.items.length, 1);
            ok(detA.items[0].kind === "assistant_message" && detA.items[0].text === "Hello world");

            // Subsequent live streaming event applies normally
            await eventSender!.send("event_delta", {
                events: [
                    env(
                        106,
                        {
                            type: "item.delta",
                            threadId: "thr_a",
                            turnId: "turn_1",
                            itemId: "msg_102",
                            field: "text",
                            delta: "!",
                        },
                        "thr_a",
                    ),
                ],
            });
            await waitFor(() => client.getSnapshot().threadDetails.thr_a?.seq === 106);
            const itA = client.getSnapshot().threadDetails.thr_a!.items[0];
            ok(itA.kind === "assistant_message" && itA.text === "Hello world!");

            // Race 2 (snapshot fallback): selectThread("thr_c") -> live shell event seq=108 arrives -> snapshot(seq: 104) resolves
            client.selectThread("thr_c");
            await waitFor(() => subCountC === 2);
            await eventSender!.send("event_delta", {
                events: [
                    env(
                        108,
                        { type: "thread.updated", thread: { ...thrC, title: "Thread C Live 108" } },
                        "thr_c",
                    ),
                ],
            });
            await waitFor(() => client.getSnapshot().shellSeq === 108);
            eq(client.getSnapshot().threadDetails.thr_c?.seq, 100);

            releaseSnapC();
            await waitFor(() => client.getSnapshot().threadDetails.thr_c?.seq === 104);
            const detC = client.getSnapshot().threadDetails.thr_c!;
            eq(detC.unsubscribed, undefined);
            eq(detC.items.length, 1);
            ok(
                detC.items[0].kind === "assistant_message" &&
                    detC.items[0].text === "Snapshot recovered",
            );

            // Race 3 (stale snapshot + catchup events): onThreadSubscribed must run between snapshot and events
            // so catchup events with seq > existing.seq are applied even when snapshot.seq < existing.seq.
            client.selectThread("thr_d");
            await waitFor(() => subCountD === 2);
            eq(client.getSnapshot().threadDetails.thr_d?.unsubscribed, true);
            releaseStaleD();
            await waitFor(() => client.getSnapshot().threadDetails.thr_d?.seq === 109);
            const detD = client.getSnapshot().threadDetails.thr_d!;
            eq(detD.unsubscribed, undefined);
            eq(detD.items.length, 1);
            ok(
                detD.items[0].kind === "assistant_message" &&
                    detD.items[0].text === "Catchup after stale snapshot",
            );
        } finally {
            client.disconnect();
            eventSender?.close();
            rpc.close();
            port.close();
            ep.close();
        }

        // 2. Plain WS transport: snapshot arriving when activeThreadId === undefined is marked unsubscribed,
        // and cached thread switch resists in-flight live shell events before replay / snapshot fallback.
        const { client: wsCli, sockets } = mkClient();
        wsCli.connect();
        handshake(sockets[0]);
        sockets[0].recv({
            type: "shell_snapshot",
            snapshot: mkShell({ seq: 100, threads: [thrA, thrB] }),
        });
        // No active thread selected -> incoming thread_snapshot must be marked unsubscribed
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({ seq: 100, thread: thrA, items: [] }),
        });
        eq(wsCli.getSnapshot().activeThreadId, undefined);
        eq(wsCli.getSnapshot().threadDetails.thr_a?.unsubscribed, true);

        // Select cached thr_a -> live shell event 105 arrives before ack -> explicit thread_subscribed ack -> replayed 102/103 arrive -> zero loss
        wsCli.selectThread("thr_a");
        eq(wsCli.getSnapshot().threadDetails.thr_a?.unsubscribed, true);
        sockets[0].recv({
            type: "event_delta",
            events: [
                env(
                    105,
                    { type: "thread.updated", thread: { ...thrA, title: "WS Live 105" } },
                    "thr_a",
                ),
            ],
        });
        eq(wsCli.getSnapshot().shellSeq, 105);
        eq(wsCli.getSnapshot().threadDetails.thr_a?.seq, 100);
        eq(wsCli.getSnapshot().threadDetails.thr_a?.unsubscribed, true);
        sockets[0].recv({ type: "thread_subscribed", threadId: "thr_a" });
        eq(wsCli.getSnapshot().threadDetails.thr_a?.unsubscribed, undefined);
        sockets[0].recv({
            type: "event_delta",
            events: [
                env(
                    102,
                    {
                        type: "item.appended",
                        item: mkItem("assistant_message", "ws_102", {
                            threadId: "thr_a",
                            seq: 102,
                            text: "WS",
                            streaming: true,
                        }),
                    },
                    "thr_a",
                ),
                env(
                    103,
                    {
                        type: "item.delta",
                        threadId: "thr_a",
                        turnId: "turn_1",
                        itemId: "ws_102",
                        field: "text",
                        delta: " replay",
                        streaming: false,
                    },
                    "thr_a",
                ),
            ],
        });
        const wsDet = wsCli.getSnapshot().threadDetails.thr_a!;
        eq(wsDet.seq, 103);
        eq(wsDet.unsubscribed, undefined);
        ok(wsDet.items[0]?.kind === "assistant_message" && wsDet.items[0].text === "WS replay");
        wsCli.disconnect();
    });

    it("clears plain-WS unsubscribed state via explicit thread_subscribed ack on 0-missed-events thread switch", () => {
        const thrA = mkT("A", { title: "Thread A" });
        const thrB = mkT("B", { path: "/a7k2m9/b", title: "Thread B" });
        const { client, sockets } = mkClient();
        client.connect();
        handshake(sockets[0]);
        sockets[0].recv({
            type: "shell_snapshot",
            snapshot: mkShell({ seq: 100, threads: [thrA, thrB] }),
        });

        // Switch A (seq 100) -> B -> A with 0 missed events
        client.selectThread("A");
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({ seq: 100, thread: thrA, items: [] }),
        });
        sockets[0].recv({ type: "thread_subscribed", threadId: "A" });
        eq(client.getSnapshot().threadDetails.A?.seq, 100);
        eq(client.getSnapshot().threadDetails.A?.unsubscribed, undefined);

        client.selectThread("B");
        sockets[0].recv({
            type: "thread_snapshot",
            snapshot: mkDetail({ seq: 100, thread: thrB, items: [] }),
        });
        sockets[0].recv({ type: "thread_subscribed", threadId: "B" });
        eq(client.getSnapshot().threadDetails.A?.unsubscribed, true);

        client.selectThread("A");
        eq(client.getSnapshot().threadDetails.A?.unsubscribed, true);
        // Server confirms subscription with 0 missed events: only thread_subscribed is sent
        sockets[0].recv({ type: "thread_subscribed", threadId: "A" });
        eq(client.getSnapshot().threadDetails.A?.unsubscribed, undefined);

        // Subsequent live turn.started and diff.comment_added events apply cleanly to threadDetails["A"]
        const liveTurn = mkTurn("turn_live_1", "A", { state: "running" });
        const liveComment = mkDC("dc_live_1", "Check edge case", {
            threadId: "A",
            filePath: "src/App.ts",
            line: 12,
        });
        sockets[0].recv({
            type: "event_delta",
            events: [
                env(101, { type: "turn.started", turn: liveTurn }, "A"),
                env(102, { type: "diff.comment_added", comment: liveComment }, "A"),
            ],
        });

        const detA = client.getSnapshot().threadDetails.A!;
        eq(detA.seq, 102);
        eq(detA.unsubscribed, undefined);
        eq(detA.turns.length, 1);
        eq(detA.turns[0]?.id, "turn_live_1");
        eq(detA.diffComments.length, 1);
        eq(detA.diffComments[0]?.id, "dc_live_1");
        eq(detA.diffComments[0]?.body, "Check edge case");
        client.disconnect();
    });
});
