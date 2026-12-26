import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import * as CR from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const [T0, BASE] = ["2026-01-01T00:00:00.000Z", "http://127.0.0.1:4310"];

class FakeWs implements CR.WebSocketLike {
    readyState: number = CR.WS_READY_STATE_CONNECTING;
    readonly sent: C.WsClientMessage[] = [];
    #ls = new Map<string, Set<(e: unknown) => void>>();
    constructor(readonly url: string) {}
    send(d: string) {
        this.sent.push(JSON.parse(d) as C.WsClientMessage);
    }
    close() {
        this.readyState = CR.WS_READY_STATE_CLOSED;
    }
    addEventListener(t: string, l: (e: unknown) => void) {
        (this.#ls.get(t) ?? this.#ls.set(t, new Set()).get(t)!).add(l);
    }
    removeEventListener(t: string, l: (e: unknown) => void) {
        this.#ls.get(t)?.delete(l);
    }
    open() {
        this.readyState = CR.WS_READY_STATE_OPEN;
        this.#ls.get("open")?.forEach((l) => l({}));
    }
    recv(m: C.WsServerMessage) {
        this.#ls.get("message")?.forEach((l) => l({ data: JSON.stringify(m) }));
    }
}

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
    title: "Main",
    pendingApprovalCount: 0,
    createdAt: T0,
    updatedAt: T0,
    ...ov,
});
const mkItem = (id: string, seq: number): C.StepItem => ({
    id,
    threadId: "thr_1",
    turnId: "turn_1",
    seq,
    kind: "user_message",
    text: `msg-${seq}`,
    createdAt: T0,
});
const mkDetail = (ov: Partial<C.ThreadDetailSnapshot> = {}): C.ThreadDetailSnapshot => ({
    eventLogId: "log_v1",
    seq: 20,
    thread: mkT(),
    turns: [],
    items: [mkItem("it_2", 12), mkItem("it_3", 13)],
    children: [],
    pendingApprovals: [],
    diff: [],
    diffComments: [],
    hasMoreItems: true,
    oldestItemSeq: 12,
    preparedCompactionReady: true,
    ...ov,
});
const okJson = (v: unknown) => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => v,
    text: async () => "",
});

describe("HarnessClient enhanced commands & HTTP helpers", () => {
    it("sends forkThread, rollbackThread, editAndResend, settleThread, and regenerateTitle commands", async () => {
        let ws!: FakeWs;
        const client = new CR.HarnessClient({
            baseUrl: BASE,
            webSocketFactory: (u) => (ws = new FakeWs(u)),
            fetch: async () => okJson({}),
        });
        client.connect();
        ws.open();
        ws.recv({
            type: "hello_ok",
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            serverVersion: "1.0.0",
            eventLogId: "log_v1",
            latestSeq: 1,
        });
        const cases: readonly (readonly [() => Promise<unknown>, C.HarnessCommand])[] = [
            [
                () =>
                    client.forkThread("thr_1", {
                        fromTurnId: "turn_2",
                        sideChat: true,
                        title: "Side",
                    }),
                {
                    type: "thread.fork",
                    threadId: "thr_1",
                    fromTurnId: "turn_2",
                    sideChat: true,
                    title: "Side",
                },
            ],
            [
                () => client.forkThread("thr_1", "Legacy title"),
                { type: "thread.fork", threadId: "thr_1", title: "Legacy title" },
            ],
            [
                () => client.rollbackThread("thr_1", "turn_2", { restoreFiles: false }),
                {
                    type: "thread.rollback",
                    threadId: "thr_1",
                    turnId: "turn_2",
                    restoreFiles: false,
                },
            ],
            [
                () => client.rollbackThread("thr_1", "turn_2"),
                { type: "thread.rollback", threadId: "thr_1", turnId: "turn_2" },
            ],
            [
                () =>
                    client.editAndResend({
                        threadId: "thr_1",
                        turnId: "turn_1",
                        message: "Updated prompt",
                        restoreFiles: true,
                    }),
                {
                    type: "thread.edit_and_resend",
                    threadId: "thr_1",
                    turnId: "turn_1",
                    message: "Updated prompt",
                    restoreFiles: true,
                },
            ],
            [() => client.settleThread("thr_1"), { type: "thread.settle", threadId: "thr_1" }],
            [
                () => client.settleThread("thr_1", true),
                { type: "thread.settle", threadId: "thr_1", unsettle: true },
            ],
            [
                () => client.regenerateTitle("thr_1"),
                { type: "thread.regenerate_title", threadId: "thr_1" },
            ],
        ];
        for (const [call, expected] of cases) {
            const p = call();
            const sent = ws.sent.at(-1);
            ok(sent?.type === "command");
            deq(sent.command, expected);
            ws.recv({ type: "command_ack", requestId: sent.requestId, result: { ok: true } });
            await p;
        }
        client.disconnect();
    });

    it("calls VCS push/PR/commit-message, getThreadPorts, and loadOlderItems with projection dedupe", async () => {
        let ws!: FakeWs;
        const calls: Array<{ body?: string }> = [];
        const routes: Record<string, unknown> = {
            "POST /api/threads/thr_1/vcs/push": { ok: true, summary: "pushed" },
            "POST /api/threads/thr_1/vcs/pr": {
                ok: true,
                summary: "opened",
                prUrl: "https://example/pr/1",
            },
            "POST /api/threads/thr_1/vcs/commit-message": { message: "feat: enhance" },
            "GET /api/threads/thr_1/items?beforeSeq=12&limit=50": {
                items: [mkItem("it_1", 10), mkItem("it_2", 12)],
                hasMore: false,
                oldestSeq: 10,
            },
            "GET /api/threads/thr_1/ports": {
                ports: [{ port: 3000, pid: 42, command: "vite", url: "http://127.0.0.1:3000" }],
            },
        };
        const client = new CR.HarnessClient({
            baseUrl: BASE,
            webSocketFactory: (u) => (ws = new FakeWs(u)),
            fetch: async (url, init) => {
                calls.push({ body: init?.body });
                const payload = routes[`${init?.method ?? "GET"} ${url.replace(BASE, "")}`];
                ok(payload !== undefined, `Unexpected request: ${init?.method ?? "GET"} ${url}`);
                return okJson(payload);
            },
        });
        client.connect();
        ws.open();
        client.selectThread("thr_1");
        ws.recv({ type: "thread_snapshot", snapshot: mkDetail() });
        eq((await client.pushThreadChanges("thr_1")).summary, "pushed");
        eq(
            (await client.createPullRequest("thr_1", { title: "PR", draft: true })).prUrl,
            "https://example/pr/1",
        );
        deq(JSON.parse(calls[1]!.body!), { title: "PR", draft: true });
        eq((await client.generateCommitMessage("thr_1")).message, "feat: enhance");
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
        deq(
            (await client.getThreadPorts("thr_1")).map((p) => p.port),
            [3000],
        );
        client.disconnect();
    });
});

describe("Projection enhanced fields", () => {
    it("projects promptCacheExpiresAt, hasMoreItems, oldestItemSeq, and prependOlderThreadItems dedupe", () => {
        let state = CR.applyShellSnapshot(CR.createInitialHarnessClientState(), {
            eventLogId: "log_v1",
            seq: 10,
            projects: [],
            sessions: [],
            threads: [mkT()],
            pendingApprovals: [],
            drivers: [],
            instances: [],
            channels: [],
            controlConnected: true,
        });
        state = CR.applyThreadSnapshot(state, mkDetail());
        deq(
            [
                state.threadDetails.thr_1?.hasMoreItems,
                state.threadDetails.thr_1?.oldestItemSeq,
                state.threadDetails.thr_1?.preparedCompactionReady,
            ],
            [true, 12, true],
        );
        const expires = "2026-01-01T00:05:00.000Z";
        state = CR.applyEventEnvelope(state, {
            eventLogId: "log_v1",
            seq: 21,
            timestamp: T0,
            threadId: "thr_1",
            event: {
                type: "thread.usage_updated",
                threadId: "thr_1",
                latestInputTokens: 500,
                latestCachedTokens: 400,
                promptCacheExpiresAt: expires,
            },
        });
        eq(state.threads.thr_1?.promptCacheExpiresAt, expires);
        const prep = CR.prependOlderThreadItems(
            state,
            "thr_1",
            [mkItem("it_0", 8), mkItem("it_2", 12)],
            false,
            8,
        );
        deq(
            [
                prep.threadDetails.thr_1?.items.map((i) => i.id),
                prep.threadDetails.thr_1?.hasMoreItems,
                prep.threadDetails.thr_1?.oldestItemSeq,
            ],
            [["it_0", "it_2", "it_3"], false, 8],
        );
        eq(CR.prependOlderThreadItems(state, "missing", [mkItem("it_x", 1)], false), state);
    });
});
