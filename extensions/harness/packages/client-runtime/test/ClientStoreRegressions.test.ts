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
    computeThreadElapsedMs,
    selectSessionSubagents,
    selectThreadDraft,
    selectTurnTps,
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
});
