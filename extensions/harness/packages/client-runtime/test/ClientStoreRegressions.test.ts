import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
    BootstrapSnapshot,
    JsonValue,
    Session,
    Thread,
    Turn,
} from "@portable-devshell/harness-contracts";

import {
    ClientStore,
    HarnessClient,
    RpcTransport,
    computeThreadElapsedMs,
    selectSessionSubagents,
    selectSessionThreads,
    selectThreadContext,
    selectThreadDraft,
    selectTurnTps,
    type WebSocketLike,
} from "../src/index.js";

function makeSession(id: string, activeThreadId: string): Session {
    return {
        id,
        projectId: "prj_1",
        activeThreadId,
        title: `Session ${id}`,
        titleLocked: false,
        lifecycle: "alive",
        revision: 1,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z",
    };
}

function makeThread(id: string, sessionId: string, overrides: Partial<Thread> = {}): Thread {
    return {
        id,
        sessionId,
        segment: "main",
        role: "main",
        status: "idle",
        backing: { kind: "owned", executionMode: "local-only" },
        driverInstanceId: "drv_1",
        driverKind: "agy",
        model: "m1",
        elapsedMs: 0,
        revision: 1,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z",
        ...overrides,
    };
}

function makeBootstrap(sessions: Session[], threads: Thread[]): BootstrapSnapshot {
    return {
        revision: 1,
        projects: [
            {
                id: "prj_1",
                name: "Test",
                workspace: "/tmp/test",
                revision: 1,
                createdAt: "2026-12-30T00:00:00.000Z",
                updatedAt: "2026-12-30T00:00:00.000Z",
            },
        ],
        sessions,
        threads,
        drivers: [],
        favoriteModels: [],
        pendingInteractions: [],
        inbox: [],
        quotas: [],
        settings: {
            defaultDriverInstanceId: "drv_1",
            defaultModel: "m1",
            defaultApprovalProfile: "auto",
            autoHandoffOnCacheExpiry: true,
            handoffMinTokens: 100_000,
            handoffTokenCap: 16_000,
            theme: "system",
            locale: "zh-CN",
            notificationsEnabled: false,
            revision: 1,
            updatedAt: "2026-12-30T00:00:00.000Z",
        },
        permissionRules: [],
        worktrees: [],
        bots: [],
        channels: [],
        triggers: [],
        skills: [],
    } as unknown as BootstrapSnapshot;
}

describe("client-runtime real incident regressions (R06 / R08 / R31 / R33 / R38)", () => {
    it("R06: drafts, attachments, and quotes stay strictly isolated per thread and removed attachments never resurrect", () => {
        const store = new ClientStore();
        store.dispatch({ type: "ui/set_draft_text", threadId: "thr_a", text: "Draft A" });
        store.dispatch({
            type: "ui/add_draft_attachment",
            threadId: "thr_a",
            attachment: {
                localId: "att_1",
                name: "shot.png",
                mimeType: "image/png",
                size: 1024,
                uploadStatus: "ready",
                attachment: { id: "att_1", name: "shot.png", mimeType: "image/png", size: 1024 },
            },
        });
        store.dispatch({
            type: "ui/set_draft_quote",
            threadId: "thr_a",
            quote: { itemId: "itm_1", text: "quoted from A" },
        });

        // Thread B must stay completely clean
        const draftB = selectThreadDraft(store.getState(), "thr_b");
        assert.equal(draftB.text, "");
        assert.equal(draftB.attachments.length, 0);
        assert.equal(draftB.quote, undefined);

        // Removing attachment in A must not resurrect on subsequent text updates
        store.dispatch({
            type: "ui/remove_draft_attachment",
            threadId: "thr_a",
            localId: "att_1",
        });
        store.dispatch({ type: "ui/set_draft_text", threadId: "thr_a", text: "Draft A edited" });
        const draftA = selectThreadDraft(store.getState(), "thr_a");
        assert.equal(draftA.text, "Draft A edited");
        assert.equal(draftA.attachments.length, 0);
    });

    it("R08: subagents stay strictly sorted by createdAt even when updatedAt/status churns", () => {
        const store = new ClientStore();
        const main = makeThread("thr_main", "ses_1");
        const sub1 = makeThread("thr_sub1", "ses_1", {
            parentThreadId: "thr_main",
            segment: "sub-1",
            role: "subagent",
            status: "running",
            createdAt: "2026-12-30T00:01:00.000Z",
            updatedAt: "2026-12-30T00:01:05.000Z",
        });
        const sub2 = makeThread("thr_sub2", "ses_1", {
            parentThreadId: "thr_main",
            segment: "sub-2",
            role: "subagent",
            status: "running",
            createdAt: "2026-12-30T00:02:00.000Z",
            updatedAt: "2026-12-30T00:02:05.000Z",
        });
        const sub3 = makeThread("thr_sub3", "ses_1", {
            parentThreadId: "thr_main",
            segment: "sub-3",
            role: "subagent",
            status: "running",
            createdAt: "2026-12-30T00:03:00.000Z",
            updatedAt: "2026-12-30T00:03:05.000Z",
        });

        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_1", "thr_main")], [main, sub3, sub1, sub2]),
        });

        const before = selectSessionSubagents(store.getState(), "ses_1").map((n) => n.thread.id);
        assert.deepEqual(before, ["thr_sub1", "thr_sub2", "thr_sub3"]);

        // Simulate aggressive activity update on sub3 and sub1
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 2,
                topic: "thread:thr_sub3",
                kind: "thread.updated",
                ts: "2026-12-30T00:05:00.000Z",
                payload: {
                    thread: {
                        ...sub3,
                        updatedAt: "2026-12-30T00:05:00.000Z",
                        activeTool: "bash_run",
                        revision: 2,
                    },
                } as unknown as JsonValue,
            },
        });

        const after = selectSessionSubagents(store.getState(), "ses_1").map((n) => n.thread.id);
        assert.deepEqual(after, ["thr_sub1", "thr_sub2", "thr_sub3"]);
    });

    it("R31: deleting a session removes it and its threads without resurrection", () => {
        const store = new ClientStore();
        const main = makeThread("thr_main", "ses_del");
        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_del", "thr_main")], [main]),
        });
        assert.ok(store.getState().server.sessions.ses_del);

        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 2,
                topic: "session:ses_del",
                kind: "session.deleted",
                ts: "2026-12-30T00:06:00.000Z",
                payload: { sessionId: "ses_del" },
            },
        });

        assert.equal(store.getState().server.sessions.ses_del, undefined);
        assert.equal(store.getState().server.threads.thr_main, undefined);
    });

    it("R33: selectTurnTps computes TPS from pure generationMs rather than inflated total wall-clock", () => {
        const turn: Turn = {
            id: "trn_1",
            threadId: "thr_main",
            state: "completed",
            prompt: "hi",
            usage: { inputTokens: 1000, outputTokens: 200 },
            timing: {
                startupMs: 4000,
                ttftMs: 1000,
                generationMs: 2000, // 200 tokens / 2s = 100 tok/s
                toolMs: 419_000,
            },
            createdAt: "2026-12-30T00:00:00.000Z",
            startedAt: "2026-12-30T00:00:00.000Z",
            completedAt: "2026-12-30T00:07:06.000Z",
        };
        const tps = selectTurnTps(turn);
        assert.equal(tps, 100);
    });

    it("R38: completed subagent elapsedMs stays locked and never regresses as clock advances", () => {
        const finished = makeThread("thr_sub_done", "ses_1", {
            parentThreadId: "thr_main",
            segment: "sub-done",
            role: "subagent",
            status: "idle",
            elapsedMs: 9200,
            activeSince: undefined,
            createdAt: "2026-12-30T00:00:00.000Z",
            updatedAt: "2026-12-30T00:00:09.200Z",
        });

        const t1 = computeThreadElapsedMs(finished, Date.parse("2026-12-30T00:00:10.000Z"));
        const t2 = computeThreadElapsedMs(finished, Date.parse("2026-12-30T00:05:00.000Z"));
        assert.equal(t1, 9200);
        assert.equal(t2, 9200);
    });

    it("prepend pagination never trims newest tail items and avoids seq holes", () => {
        const store = new ClientStore({ maxItemsPerThread: 5 });
        const main = makeThread("thr_main", "ses_1");
        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_1", "thr_main")], [main]),
        });
        const mkItem = (seq: number) => ({
            id: `itm_${seq}`,
            threadId: "thr_main",
            seq,
            kind: "user_message" as const,
            text: `msg ${seq}`,
            createdAt: "2026-12-30T00:00:00.000Z",
        });
        store.dispatch({
            type: "server/transcript_page",
            mode: "replace",
            page: {
                threadId: "thr_main",
                items: [mkItem(6), mkItem(7), mkItem(8), mkItem(9), mkItem(10)],
                turns: [],
                hasMore: true,
                oldestSeq: 6,
            },
        });
        store.dispatch({
            type: "server/transcript_page",
            mode: "prepend",
            page: {
                threadId: "thr_main",
                items: [mkItem(1), mkItem(2), mkItem(3), mkItem(4), mkItem(5)],
                turns: [],
                hasMore: false,
                oldestSeq: 1,
            },
        });
        const seqs = store.getState().server.itemsByThread.thr_main?.items.map((i) => i.seq);
        assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it("bootstrap clears unsubscribed cached threads and rollback cleans deletedTurnIds & pending interactions", () => {
        const store = new ClientStore();
        const t1 = makeThread("thr_1", "ses_1");
        const t2 = makeThread("thr_2", "ses_2");
        const snap = makeBootstrap(
            [makeSession("ses_1", "thr_1"), makeSession("ses_2", "thr_2")],
            [t1, t2],
        );
        store.dispatch({ type: "server/bootstrap", snapshot: snap });
        store.dispatch({ type: "server/subscribe_thread", threadId: "thr_1" });
        store.dispatch({
            type: "server/transcript_page",
            page: {
                threadId: "thr_1",
                items: [
                    {
                        id: "itm_1",
                        threadId: "thr_1",
                        seq: 1,
                        kind: "user_message",
                        text: "keep",
                        createdAt: "2026-12-30T00:00:00.000Z",
                    },
                    {
                        id: "itm_2",
                        threadId: "thr_1",
                        seq: 2,
                        kind: "user_message",
                        text: "drop",
                        createdAt: "2026-12-30T00:01:00.000Z",
                    },
                ],
                turns: [
                    {
                        id: "trn_1",
                        threadId: "thr_1",
                        state: "completed",
                        prompt: "keep",
                        createdAt: "2026-12-30T00:00:00.000Z",
                    },
                    {
                        id: "trn_2",
                        threadId: "thr_1",
                        state: "running",
                        prompt: "drop",
                        createdAt: "2026-12-30T00:01:00.000Z",
                    },
                ],
                hasMore: false,
            },
        });
        store.dispatch({
            type: "server/transcript_page",
            page: {
                threadId: "thr_2",
                items: [
                    {
                        id: "itm_old",
                        threadId: "thr_2",
                        seq: 1,
                        kind: "user_message",
                        text: "stale",
                        createdAt: "2026-12-30T00:00:00.000Z",
                    },
                ],
                turns: [],
                hasMore: false,
            },
        });
        // Re-bootstrap clears unsubscribed thr_2 cache while keeping subscribed thr_1
        store.dispatch({ type: "server/bootstrap", snapshot: { ...snap, revision: 2 } });
        assert.ok(store.getState().server.itemsByThread.thr_1);
        assert.equal(store.getState().server.itemsByThread.thr_2, undefined);

        // Add pending interaction and optimistic message on thr_1, then roll back
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 3,
                topic: "thread:thr_1",
                kind: "interaction.created",
                ts: "2026-12-30T00:02:00.000Z",
                payload: {
                    interaction: {
                        id: "int_1",
                        threadId: "thr_1",
                        turnId: "trn_2",
                        kind: "approval",
                        status: "pending",
                        title: "Approve?",
                        createdAt: "2026-12-30T00:02:00.000Z",
                    },
                } as unknown as JsonValue,
            },
        });
        store.dispatch({
            type: "ui/add_optimistic",
            message: { id: "opt_1", threadId: "thr_1", text: "pending", createdAt: "" },
        });
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 4,
                topic: "thread:thr_1",
                kind: "thread.rolled_back",
                ts: "2026-12-30T00:03:00.000Z",
                payload: {
                    thread: t1,
                    cutoffSeq: 1,
                    deletedTurnIds: ["trn_2"],
                } as unknown as JsonValue,
            },
        });
        assert.deepEqual(
            store.getState().server.itemsByThread.thr_1?.items.map((i) => i.id),
            ["itm_1"],
        );
        assert.deepEqual(
            store.getState().server.turnsByThread.thr_1?.map((t) => t.id),
            ["trn_1"],
        );
        assert.equal(store.getState().server.pendingInteractions.int_1, undefined);
        assert.equal(store.getState().ui.optimisticByThread.thr_1, undefined);
    });

    it("RpcTransport forces full bootstrap when eventLogId changes on sync.since", async () => {
        const sentMethods: string[] = [];
        let listeners: Record<string, ((arg?: unknown) => void)[]> = {};
        let bootstrapCount = 0;
        let phase = 1;
        const fakeWs = (): WebSocketLike => {
            listeners = {};
            const ws: WebSocketLike = {
                readyState: 1,
                send(raw: string) {
                    const req = JSON.parse(raw) as { id: string; method: string };
                    sentMethods.push(req.method);
                    let result: unknown;
                    if (req.method === "sync.bootstrap") {
                        result = {
                            ...makeBootstrap([], []),
                            revision: phase === 1 ? 10 : 2,
                            eventLogId: phase === 1 ? "log_A" : "log_B",
                        };
                    } else if (req.method === "sync.since") {
                        result = {
                            gap: false,
                            events: [],
                            latestRevision: 10,
                            eventLogId: "log_B",
                        };
                    }
                    queueMicrotask(() => {
                        for (const fn of listeners.message ?? []) {
                            fn(JSON.stringify({ type: "res", id: req.id, ok: true, result }));
                        }
                    });
                },
                close() {},
                on(ev, fn) {
                    (listeners[ev] ??= []).push(fn);
                },
                off(ev, fn) {
                    listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== fn);
                },
            };
            queueMicrotask(() => {
                for (const fn of listeners.open ?? []) fn();
            });
            return ws;
        };

        const transport = new RpcTransport({
            baseUrl: "http://127.0.0.1:4190",
            autoReconnect: false,
            webSocketFactory: fakeWs,
            callbacks: {
                onBootstrap: () => {
                    bootstrapCount += 1;
                },
            },
        });
        transport.connect();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(bootstrapCount, 1);

        phase = 2;
        await transport.syncNow();
        assert.equal(bootstrapCount, 2);
        assert.deepEqual(sentMethods, ["sync.bootstrap", "sync.since", "sync.bootstrap"]);
        transport.dispose();
    });

    it("RpcTransport exchanges bearer token for ?ticket= on WS connect (and falls back on 404, stops on 401)", async () => {
        const openedUrls: string[] = [];
        const ticketRequests: { url: string; auth?: string; body?: string }[] = [];
        let ticketStatus = 200;

        const fakeWs = (url: string): WebSocketLike => {
            openedUrls.push(url);
            const listeners: Record<string, ((arg?: unknown) => void)[]> = {};
            const ws: WebSocketLike = {
                readyState: 1,
                send(raw: string) {
                    const req = JSON.parse(raw) as { id: string; method: string };
                    queueMicrotask(() => {
                        for (const fn of listeners.message ?? []) {
                            fn(
                                JSON.stringify({
                                    type: "res",
                                    id: req.id,
                                    ok: true,
                                    result: makeBootstrap([], []),
                                }),
                            );
                        }
                    });
                },
                close() {},
                on(ev, fn) {
                    (listeners[ev] ??= []).push(fn);
                },
                off(ev, fn) {
                    listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== fn);
                },
            };
            queueMicrotask(() => {
                for (const fn of listeners.open ?? []) fn();
            });
            return ws;
        };

        const fakeFetch = async (
            input: string,
            init?: { headers?: Readonly<Record<string, string>>; body?: unknown },
        ) => {
            ticketRequests.push({
                url: input,
                ...(init?.headers?.Authorization ? { auth: init.headers.Authorization } : {}),
                ...(typeof init?.body === "string" ? { body: init.body } : {}),
            });
            return {
                ok: ticketStatus >= 200 && ticketStatus < 300,
                status: ticketStatus,
                statusText: ticketStatus === 200 ? "OK" : "Error",
                async json() {
                    return { ticket: "ot_ticket_abc", expiresAt: Date.now() + 30_000 };
                },
                async text() {
                    return "";
                },
            };
        };

        // 1. Happy path: exchanges bearer token for ?ticket= and never puts ?token= in WS URL
        const t1 = new RpcTransport({
            baseUrl: "http://127.0.0.1:4190",
            token: "secret-bearer-token",
            autoReconnect: false,
            fetchImpl: fakeFetch,
            webSocketFactory: fakeWs,
        });
        t1.connect();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(ticketRequests.length, 1);
        assert.equal(ticketRequests[0]?.url, "http://127.0.0.1:4190/api/auth/ws-ticket");
        assert.equal(ticketRequests[0]?.auth, "Bearer secret-bearer-token");
        assert.equal(ticketRequests[0]?.body, JSON.stringify({ purpose: "rpc" }));
        assert.equal(openedUrls[0], "ws://127.0.0.1:4190/rpc?ticket=ot_ticket_abc");
        assert.ok(!openedUrls[0]?.includes("token="));
        assert.equal(t1.getConnectionState(), "connected");
        t1.dispose();

        // 2. Older daemon returning 404 gracefully falls back to ?token=
        ticketStatus = 404;
        const t2 = new RpcTransport({
            baseUrl: "http://127.0.0.1:4190",
            token: "secret-bearer-token",
            autoReconnect: false,
            fetchImpl: fakeFetch,
            webSocketFactory: fakeWs,
        });
        t2.connect();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(openedUrls[1], "ws://127.0.0.1:4190/rpc?token=secret-bearer-token");
        t2.dispose();

        // 3. 401 surfaces auth error cleanly and does not tight-retry even with autoReconnect: true
        ticketStatus = 401;
        const states: { state: string; error?: string }[] = [];
        const beforeCount = ticketRequests.length;
        const t3 = new RpcTransport({
            baseUrl: "http://127.0.0.1:4190",
            token: "bad-token",
            autoReconnect: true,
            reconnectInitialDelayMs: 10,
            fetchImpl: fakeFetch,
            webSocketFactory: fakeWs,
            callbacks: {
                onConnectionState: (state, error) =>
                    states.push({ state, ...(error ? { error } : {}) }),
            },
        });
        t3.connect();
        await new Promise((r) => setTimeout(r, 45));
        assert.equal(ticketRequests.length - beforeCount, 1);
        assert.equal(t3.getConnectionState(), "disconnected");
        assert.match(states[states.length - 1]?.error ?? "", /401/);
        t3.dispose();

        // 4. Rapid disconnect + reconnect during async ticket exchange drops stale ticket safely
        ticketStatus = 200;
        const resolvers: Array<() => void> = [];
        let callIdx = 0;
        const raceUrls: string[] = [];
        const slowFetch = async () => {
            const idx = ++callIdx;
            await new Promise<void>((resolve) => resolvers.push(resolve));
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                async json() {
                    return { ticket: `ticket_${idx}`, expiresAt: Date.now() + 30_000 };
                },
                async text() {
                    return "";
                },
            };
        };
        const t4 = new RpcTransport({
            baseUrl: "http://127.0.0.1:4190",
            token: "secret-bearer-token",
            autoReconnect: false,
            fetchImpl: slowFetch,
            webSocketFactory: (url) => {
                raceUrls.push(url);
                return fakeWs(url);
            },
        });
        t4.connect();
        t4.disconnect("cancelled");
        t4.connect();
        resolvers[0]?.();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(raceUrls.length, 0);
        resolvers[1]?.();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(raceUrls, ["ws://127.0.0.1:4190/rpc?ticket=ticket_2"]);
        t4.dispose();
    });

    it("perf: usage.updated does not mutate state.server.threads and selectThreadContext merges live usage", () => {
        const store = new ClientStore();
        const t1 = makeThread("thr_1", "ses_1", {
            context: { inputTokens: 1000, window: 200_000 },
        });
        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_1", "thr_1")], [t1]),
        });
        const threadsBefore = store.getState().server.threads;
        store.dispatch({
            type: "server/transient",
            frame: {
                type: "transient",
                kind: "usage.updated",
                threadId: "thr_1",
                usage: { inputTokens: 5432, outputTokens: 0, cachedTokens: 2000 },
            },
        });
        assert.equal(store.getState().server.threads, threadsBefore);
        assert.deepEqual(selectThreadContext(store.getState(), "thr_1"), {
            inputTokens: 5432,
            window: 200_000,
            cachedTokens: 2000,
        });

        // Committed thread.updated clears streamingUsageByThread override
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 2,
                topic: "thread:thr_1",
                kind: "thread.updated",
                ts: "2026-12-30T00:05:00.000Z",
                payload: {
                    thread: {
                        ...t1,
                        context: { inputTokens: 6000, window: 200_000 },
                        revision: 2,
                    },
                } as unknown as JsonValue,
            },
        });
        assert.equal(store.getState().server.streamingUsageByThread.thr_1, undefined);
        assert.equal(selectThreadContext(store.getState(), "thr_1")?.inputTokens, 6000);
    });

    it("perf: threadsBySession index, upsertItem ordering, and bounded turns/workspaces stay consistent", () => {
        const store = new ClientStore({ maxTurnsPerThread: 3, maxCachedWorkspaces: 2 });
        const t1 = makeThread("thr_1", "ses_1");
        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_1", "thr_1")], [t1]),
        });
        assert.deepEqual(
            selectSessionThreads(store.getState(), "ses_1").map((t) => t.id),
            ["thr_1"],
        );

        // Out-of-order + tail append + in-place update on upsertItem
        const emitItem = (rev: number, id: string, seq: number, text: string) =>
            store.dispatch({
                type: "server/event",
                event: {
                    type: "event",
                    revision: rev,
                    topic: "thread:thr_1",
                    kind: "item.created",
                    ts: "2026-12-30T00:00:00.000Z",
                    payload: {
                        item: {
                            id,
                            threadId: "thr_1",
                            seq,
                            kind: "user_message",
                            text,
                            createdAt: "2026-12-30T00:00:00.000Z",
                        },
                    } as unknown as JsonValue,
                },
            });
        emitItem(2, "i2", 2, "two");
        emitItem(3, "i1", 1, "one");
        emitItem(4, "i3", 3, "three");
        emitItem(5, "i2", 2, "two-updated");
        assert.deepEqual(
            store
                .getState()
                .server.itemsByThread.thr_1?.items.map((i) => [
                    i.id,
                    i.kind === "user_message" ? i.text : "",
                ]),
            [
                ["i1", "one"],
                ["i2", "two-updated"],
                ["i3", "three"],
            ],
        );

        // Bounded turnsByThread (max 3)
        for (let i = 1; i <= 5; i += 1) {
            store.dispatch({
                type: "server/event",
                event: {
                    type: "event",
                    revision: 10 + i,
                    topic: "thread:thr_1",
                    kind: "turn.created",
                    ts: `2026-12-30T00:0${i}:00.000Z`,
                    payload: {
                        turn: {
                            id: `trn_${i}`,
                            threadId: "thr_1",
                            state: "completed",
                            prompt: `p${i}`,
                            createdAt: `2026-12-30T00:0${i}:00.000Z`,
                        },
                    } as unknown as JsonValue,
                },
            });
        }
        assert.deepEqual(
            store.getState().server.turnsByThread.thr_1?.map((t) => t.id),
            ["trn_3", "trn_4", "trn_5"],
        );

        // Bounded workspaceBySession (max 2, never evicting active session)
        store.dispatch({ type: "ui/set_route", route: { view: "chat", sessionId: "ses_1" } });
        store.dispatch({
            type: "ui/patch_workspace",
            sessionId: "ses_1",
            patch: { diff: { commitMsg: "a" } },
        });
        store.dispatch({
            type: "ui/patch_workspace",
            sessionId: "ses_2",
            patch: { diff: { commitMsg: "b" } },
        });
        store.dispatch({
            type: "ui/patch_workspace",
            sessionId: "ses_3",
            patch: { diff: { commitMsg: "c" } },
        });
        const wsKeys = Object.keys(store.getState().ui.workspaceBySession).sort();
        assert.deepEqual(wsKeys, ["ses_1", "ses_3"]);
    });

    it("perf: HarnessClient coalesces item.delta frames and flushes deterministically before committed events", async () => {
        const listeners: Record<string, ((arg?: unknown) => void)[]> = {};
        const t1 = makeThread("thr_1", "ses_1");
        const fakeWs = (): WebSocketLike => {
            const ws: WebSocketLike = {
                readyState: 1,
                send(raw: string) {
                    const req = JSON.parse(raw) as { id: string; method: string };
                    if (req.method === "sync.bootstrap") {
                        queueMicrotask(() => {
                            for (const fn of listeners.message ?? []) {
                                fn(
                                    JSON.stringify({
                                        type: "res",
                                        id: req.id,
                                        ok: true,
                                        result: makeBootstrap(
                                            [makeSession("ses_1", "thr_1")],
                                            [t1],
                                        ),
                                    }),
                                );
                            }
                        });
                    }
                },
                close() {},
                on(ev, fn) {
                    (listeners[ev] ??= []).push(fn);
                },
                off(ev, fn) {
                    listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== fn);
                },
            };
            queueMicrotask(() => {
                for (const fn of listeners.open ?? []) fn();
            });
            return ws;
        };

        const client = new HarnessClient({
            baseUrl: "http://127.0.0.1:4190",
            autoReconnect: false,
            webSocketFactory: fakeWs,
        });
        client.connect();
        await new Promise((r) => setTimeout(r, 20));

        let notifyCount = 0;
        const unsub = client.store.subscribe(() => {
            notifyCount += 1;
        });

        const sendMsg = (frame: unknown) => {
            for (const fn of listeners.message ?? []) fn(JSON.stringify(frame));
        };

        // Burst of 5 deltas for the same item -> 0 immediate dispatches until flush
        for (const chunk of ["Hel", "lo", ", ", "wor", "ld!"]) {
            sendMsg({
                type: "transient",
                kind: "item.delta",
                threadId: "thr_1",
                turnId: "trn_1",
                itemId: "itm_stream",
                itemKind: "assistant_message",
                delta: chunk,
            });
        }
        assert.equal(notifyCount, 0);

        // Wait for 32ms fallback timer -> single coalesced dispatch!
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(notifyCount, 1);
        assert.equal(
            client.store.getState().server.streamingByThread.thr_1?.items.itm_stream?.text,
            "Hello, world!",
        );

        // Pending delta flushes BEFORE committed item.created arrives, so committed item prunes it cleanly
        sendMsg({
            type: "transient",
            kind: "item.delta",
            threadId: "thr_1",
            turnId: "trn_1",
            itemId: "itm_stream",
            itemKind: "assistant_message",
            delta: " More.",
        });
        sendMsg({
            type: "event",
            revision: 2,
            topic: "thread:thr_1",
            kind: "item.created",
            ts: "2026-12-30T00:01:00.000Z",
            payload: {
                item: {
                    id: "itm_stream",
                    threadId: "thr_1",
                    turnId: "trn_1",
                    seq: 1,
                    kind: "assistant_message",
                    text: "Hello, world! More.",
                    createdAt: "2026-12-30T00:01:00.000Z",
                },
            },
        });
        assert.equal(
            client.store.getState().server.streamingByThread.thr_1?.items.itm_stream,
            undefined,
        );
        assert.equal(
            client.store.getState().server.itemsByThread.thr_1?.items[0]?.id,
            "itm_stream",
        );

        unsub();
        client.dispose();
    });

    it("session.era_handoff indexes newThread in threadsBySession and mid-turn thread.updated preserves streamingUsageByThread", () => {
        const store = new ClientStore();
        const t1 = makeThread("thr_1", "ses_1", {
            status: "running",
            context: { inputTokens: 1000, window: 200_000 },
        });
        store.dispatch({
            type: "server/bootstrap",
            snapshot: makeBootstrap([makeSession("ses_1", "thr_1")], [t1]),
        });

        // Streaming usage update overrides thread.context without mutating threads
        store.dispatch({
            type: "server/transient",
            frame: {
                type: "transient",
                kind: "usage.updated",
                threadId: "thr_1",
                usage: { inputTokens: 4500, outputTokens: 0, contextWindow: 200_000 },
            },
        });
        assert.equal(selectThreadContext(store.getState(), "thr_1")?.inputTokens, 4500);

        // Mid-turn thread.updated with unchanged context keeps live streaming usage
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 2,
                topic: "thread:thr_1",
                kind: "thread.updated",
                ts: "2026-12-30T00:01:00.000Z",
                payload: {
                    thread: { ...t1, activeTool: "bash_run", revision: 2 },
                } as unknown as JsonValue,
            },
        });
        assert.equal(selectThreadContext(store.getState(), "thr_1")?.inputTokens, 4500);

        // Terminal turn.completed clears streamingUsageByThread even without embedded thread
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 3,
                topic: "thread:thr_1",
                kind: "turn.completed",
                ts: "2026-12-30T00:02:00.000Z",
                payload: {
                    turn: {
                        id: "trn_1",
                        threadId: "thr_1",
                        state: "completed",
                        prompt: "hi",
                        createdAt: "2026-12-30T00:00:00.000Z",
                    },
                } as unknown as JsonValue,
            },
        });
        assert.equal(store.getState().server.streamingUsageByThread.thr_1, undefined);

        // session.era_handoff must index newThread in threadsBySession
        const oldThr = makeThread("thr_1", "ses_1", { segment: ".era-1", status: "frozen" });
        const newThr = makeThread("thr_2", "ses_1", { segment: "main", status: "idle" });
        store.dispatch({
            type: "server/event",
            event: {
                type: "event",
                revision: 4,
                topic: "session:ses_1",
                kind: "session.era_handoff",
                ts: "2026-12-30T00:03:00.000Z",
                payload: {
                    session: makeSession("ses_1", "thr_2"),
                    oldThread: oldThr,
                    newThread: newThr,
                } as unknown as JsonValue,
            },
        });
        const indexedIds = selectSessionThreads(store.getState(), "ses_1").map((t) => t.id);
        assert.deepEqual(indexedIds.sort(), ["thr_1", "thr_2"]);
    });
});
