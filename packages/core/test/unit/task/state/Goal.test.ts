import assert from "node:assert/strict";
import test from "node:test";
import { GOAL_EXECUTION_LEASE_MS, GoalState } from "../../../../src/task/goal/storage/State.ts";

const BASE_TIME = Date.parse("2026-08-20T12:00:00.000Z");

function goalHarness(goalId: string | (() => string), objective?: string) {
    let now = BASE_TIME;
    const state = new GoalState({
        goalId: typeof goalId === "function" ? goalId : () => goalId,
        now: () => new Date(now).toISOString(),
    });
    let document = state.emptyDocument();
    const api = {
        state,
        get document() {
            return document;
        },
        set document(next) {
            document = next;
        },
        iso: () => new Date(now).toISOString(),
        tick(ms: number) {
            now += ms;
        },
        read: (ctxId = "ctx-goal") => state.read(document, ctxId),
        manage(input: Parameters<GoalState["manage"]>[1], ctxId = "ctx-goal") {
            const res = state.manage(document, input, ctxId);
            document = res.document;
            return res.result;
        },
        cont(input: Parameters<GoalState["continuation"]>[1], ctxId = "ctx-goal") {
            const res = state.continuation(document, input, ctxId);
            document = res.document;
            return res.result;
        },
        touch(kind?: Parameters<GoalState["touch"]>[2], ctxId = "ctx-goal") {
            const res = state.touch(document, ctxId, kind);
            document = res.document;
            return res.result;
        },
        reentry(epoch?: number, ctxId = "ctx-goal") {
            document = state.reentry(document, ctxId, epoch).document;
        },
        dispatch(claimId: string, extra: Record<string, unknown> = {}) {
            api.cont({ action: "claim", available: true, claimId, ...extra });
            api.cont({ action: "attempt", claimId, ...extra });
            api.cont({ accepted: true, action: "report", claimId, ...extra });
        },
    };
    if (objective !== undefined) api.manage({ action: "start", objective });
    return api;
}

test("GoalState detects an abandoned active Goal after one minute", () => {
    assert.equal(GOAL_EXECUTION_LEASE_MS, 60_000);
});

test("GoalState holds a final objective until explicit finish and accepts legacy persisted steps", () => {
    let ids = 0;
    const h = goalHarness(() => `goal-${++ids}`);
    const initial = h.manage({ action: "start", objective: "Ship Workspace Goal mode" });
    assert.equal(initial?.goalId, "goal-1");
    assert.equal(initial?.status, "active");
    assert.equal("steps" in (initial ?? {}), false);
    h.tick(1_000);
    assert.equal(
        h.manage({ action: "update", note: "Changes recorded in persistent Memory" })?.status,
        "active",
    );
    const legacy = h.state.normalizeDocument({
        version: 1,
        goals: [
            {
                ...h.document.goals[0],
                steps: [{ id: "work", text: "Old plan", status: "completed" }],
            },
        ],
    });
    h.document = legacy;
    assert.equal(h.read()?.status, "active");
    assert.equal("steps" in legacy.goals[0]!, false);
    const finished = h.manage({ action: "finish" });
    assert.equal(finished?.status, "completed");
    assert.equal(finished?.continuationDue, false);
    assert.throws(() => h.manage({ action: "finish" }), /already completed/u);
    assert.equal(h.manage({ action: "start", objective: "Second goal" })?.goalId, "goal-2");
    assert.equal(h.manage({ action: "stop" })?.status, "stopped");
});

test("GoalState continuation claims are validated against agent activity and count only dispatched attempts", () => {
    const h = goalHarness("goal-fixed", "Continue autonomously");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);

    assert.equal(h.cont({ action: "claim", available: true, claimId: "claim-1" }).claimed, true);
    assert.equal(h.read()?.continuationCount, 0);

    h.tick(1_000);
    h.touch();
    assert.equal(h.cont({ action: "validate", available: true, claimId: "claim-1" }).valid, false);
    assert.equal(h.read()?.continuationCount, 0);

    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.cont({ action: "claim", available: true, claimId: "claim-2" }).claimed, true);
    assert.equal(h.cont({ action: "validate", available: true, claimId: "claim-2" }).valid, true);
    assert.equal(h.cont({ action: "attempt", claimId: "claim-2" }).attempted, true);
    assert.equal(h.read()?.continuationUncertain, true);

    h.cont({ accepted: true, action: "report", claimId: "claim-2" });
    assert.equal(h.read()?.continuationCount, 1);
    assert.equal(h.read()?.continuationDue, false);

    h.tick(GOAL_EXECUTION_LEASE_MS * 10);
    assert.equal(h.read()?.continuationDue, false);

    h.touch();
    assert.equal(h.read()?.continuationCount, 1);
    h.tick(GOAL_EXECUTION_LEASE_MS * 10);
    assert.equal(h.read()?.continuationDue, false);

    h.manage({ action: "update", note: "Keep working after durable progress" });
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);
    h.cont({ action: "claim", available: true, claimId: "claim-rejected" });
    h.cont({ accepted: false, action: "report", claimId: "claim-rejected" });
    assert.equal(h.read()?.continuationCount, 0);

    h.manage({ action: "block", note: "Need user input" });
    assert.equal(h.read()?.continuationCount, 0);
    h.manage({ action: "update", objective: "Still waiting for input" });
    assert.equal(h.read()?.status, "blocked");
    h.tick(GOAL_EXECUTION_LEASE_MS * 2);
    assert.equal(h.read()?.continuationDue, false);
});

test("GoalState retires an attempted continuation without stopping or progressing the Goal", () => {
    const h = goalHarness("goal-fixed", "Keep Goal durable");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.cont({ action: "claim", available: true, claimId: "claim-retire" });
    h.cont({ action: "attempt", claimId: "claim-retire" });
    assert.equal(h.read()?.continuationUncertain, true);

    assert.equal(h.cont({ action: "retire", goalId: "goal-fixed" }).retired, true);
    const goal = h.read();
    assert.equal(goal?.status, "active");
    assert.equal(goal?.continuationPending, false);
    assert.equal(goal?.continuationUncertain, false);
    assert.equal(goal?.continuationCount, 0);

    assert.equal(h.cont({ action: "retire", goalId: "goal-fixed" }).retired, true);
    assert.equal(h.read()?.status, "active");
});

test("GoalState user-initiated resume uses the durable continuation fence without waiting for inactivity", () => {
    const h = goalHarness("goal-user-resume", "Resume immediately");
    assert.equal(h.read()?.continuationDue, false);
    const base = { claimId: "claim-user", goalId: "goal-user-resume", userInitiated: true };
    assert.equal(h.cont({ action: "claim", available: true, ...base }).claimed, true);
    h.cont({ action: "attempt", ...base });
    assert.equal(h.read()?.continuationUncertain, true);
    h.tick(GOAL_EXECUTION_LEASE_MS * 10);
    assert.equal(h.read()?.continuationDue, false);
    h.cont({ accepted: true, action: "report", ...base });
    assert.equal(h.read()?.continuationPending, false);
    assert.equal(h.read()?.continuationCount, 1);
});

test("GoalState continuation claim is fenced by stable goal identity", () => {
    const h = goalHarness("goal-current", "Current Goal");
    const stale = h.cont({
        action: "claim",
        available: true,
        claimId: "claim-stale",
        goalId: "goal-old",
        userInitiated: true,
    });
    assert.equal(stale.claimed, false);
    assert.equal((stale.goal as { goalId?: string } | undefined)?.goalId, "goal-current");
    assert.equal(h.read()?.continuationPending, false);
});

test("GoalState separates agent activity from durable Goal progress", () => {
    const h = goalHarness("goal-progress", "Track real progress");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.dispatch("claim-1");
    const progressAt = h.read()?.lastProgressAt;
    assert.equal(h.read()?.continuationCount, 1);

    h.tick(1_000);
    h.touch();
    assert.equal(h.read()?.continuationCount, 1);
    assert.equal(h.read()?.lastProgressAt, progressAt);
    h.tick(GOAL_EXECUTION_LEASE_MS * 10);
    assert.equal(h.read()?.continuationDue, false);

    h.tick(1_000);
    h.manage({ action: "update", note: "Status only" });
    assert.equal(h.read()?.continuationCount, 0);
    assert.notEqual(h.read()?.lastProgressAt, progressAt);

    h.tick(1_000);
    h.manage({ action: "update", note: "Meaningful work completed" });
    assert.equal(h.read()?.continuationCount, 0);
    assert.notEqual(h.read()?.lastProgressAt, progressAt);
});

test("GoalState observation-only activity does not extend the execution lease", () => {
    const h = goalHarness("goal-observation-lease", "Do real work");
    h.tick(GOAL_EXECUTION_LEASE_MS - 5_000);
    h.touch("observation");
    assert.equal(h.read()?.continuationDue, false);
    h.tick(5_001);
    assert.equal(h.read()?.continuationDue, true);
});

test("GoalState distinguishes observation, execution, re-entry, and durable progress", () => {
    const h = goalHarness("goal-evidence", "Track evidence");
    const startedAt = h.read()!.lastAgentActivityAt;

    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.dispatch("claim-1");
    let snapshot = h.read()!;
    assert.equal(snapshot.lastAgentActivityAt, startedAt);
    assert.equal(snapshot.lastReentryAt, h.iso());
    assert.equal(snapshot.noActionStreak, 0);
    assert.equal(snapshot.continuationDue, false);

    h.tick(1_000);
    h.touch("observation");
    snapshot = h.read()!;
    assert.equal(snapshot.lastExecutionAt, undefined);
    assert.equal(snapshot.noActionStreak, 0);

    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.cont({ action: "claim", available: true, claimId: "claim-2" }).claimed, false);
    assert.equal(h.read()!.noActionStreak, 0);

    h.tick(1_000);
    h.touch("mutation");
    snapshot = h.read()!;
    assert.equal(snapshot.noActionStreak, 0);
    assert.equal(snapshot.lastExecutionAt, h.iso());
    assert.equal(snapshot.progressEpoch, 1);
    assert.equal(snapshot.lastProgressAt, h.iso());

    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.cont({ action: "claim", available: true, claimId: "claim-3" }).claimed, true);
    snapshot = h.read()!;
    assert.equal(snapshot.continuationPending, true);
    assert.equal(snapshot.noActionStreak, 0);
    assert.equal(snapshot.stagnationStreak, 0);

    h.tick(1_000);
    h.manage({ action: "update", note: "Meaningful work completed" });
    snapshot = h.read()!;
    assert.equal(snapshot.noActionStreak, 0);
    assert.equal(snapshot.stagnationStreak, 0);
    assert.equal(snapshot.lastProgressAt, h.iso());
    assert.equal(snapshot.progressEpoch, 2);
});

test("GoalState records an external wait wake as re-entry without faking Agent activity", () => {
    const h = goalHarness("goal-wait-wake", "Resume after wait");
    const activityAt = h.read()!.lastAgentActivityAt;
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);

    h.reentry();
    const snapshot = h.read()!;
    assert.equal(snapshot.lastAgentActivityAt, activityAt);
    assert.equal(snapshot.lastReentryAt, h.iso());
    assert.equal(snapshot.continuationDue, false);

    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(
        h.cont({ action: "claim", available: true, claimId: "claim-after-wait" }).claimed,
        false,
    );
    assert.equal(h.read()!.noActionStreak, 0);
});

test("GoalState re-arms from progress epoch even when progress and re-entry share a timestamp", () => {
    const h = goalHarness("goal-progress-epoch", "Track causal progress");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.dispatch("claim-epoch");
    h.manage({ action: "update", note: "Do work with real progress" });
    const sameTimestamp = h.read()!;
    assert.equal(sameTimestamp.lastProgressAt, sameTimestamp.lastReentryAt);
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);
});

test("GoalState user pause fences continuation until an explicit user resume", () => {
    const h = goalHarness("goal-paused", "Pause safely");
    const progressAt = h.read()?.lastProgressAt;
    h.manage({ action: "pause", userControl: true });
    assert.equal(h.read()?.status, "paused");
    assert.equal(h.read()?.lastProgressAt, progressAt);
    h.tick(GOAL_EXECUTION_LEASE_MS * 3);
    assert.equal(h.read()?.continuationDue, false);
    assert.throws(
        () => h.manage({ action: "resume" }),
        /paused Workspace Goal requires an explicit user resume/u,
    );
    h.manage({ action: "resume", userControl: true });
    assert.equal(h.read()?.status, "active");
    assert.equal(h.read()?.lastProgressAt, progressAt);
    assert.equal(h.read()?.continuationDue, false);
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);
});

test("GoalState fences stale Workspace UI actions by goal id and revision", () => {
    const h = goalHarness("goal-current", "Protected goal");
    const revision = h.read()?.revision ?? 0;
    assert.throws(
        () =>
            h.manage({ action: "stop", expectedGoalId: "goal-stale", expectedRevision: revision }),
        /changed from goal-stale/u,
    );
    assert.throws(
        () =>
            h.manage({
                action: "stop",
                expectedGoalId: "goal-current",
                expectedRevision: revision + 1,
            }),
        /changed from revision/u,
    );
    assert.equal(h.read()?.status, "active");
});

test("GoalState clears ambiguous delivery after definitive Host rejection or observed agent activity", () => {
    const h = goalHarness("goal-fixed", "Continue safely");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.cont({ action: "claim", available: true, claimId: "claim-1" });
    h.cont({ action: "validate", available: true, claimId: "claim-1" });
    h.cont({ action: "attempt", claimId: "claim-1" });

    h.tick(60 * 60 * 1_000);
    const snapshot = h.read();
    assert.equal(snapshot?.continuationUncertain, true);
    assert.equal(snapshot?.continuationPending, true);
    assert.equal(snapshot?.continuationDue, false);
    h.cont({ accepted: false, action: "report", claimId: "claim-1" });
    assert.equal(h.read()?.continuationUncertain, false);
    assert.equal(h.read()?.continuationPending, false);

    const observed = h.touch();
    assert.equal(observed?.continuationUncertain, false);
    assert.equal(observed?.continuationPending, false);
    assert.equal(observed?.continuationDue, false);
});

test("GoalState treats Agent activity after dispatch attempt as accepted delivery evidence", () => {
    const h = goalHarness("goal-fast-activity", "Settle a fast accepted wake");
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    h.cont({ action: "claim", available: true, claimId: "claim-fast" });
    h.cont({ action: "attempt", claimId: "claim-fast" });

    h.tick(1);
    const observed = h.touch("execution");
    assert.equal(observed?.continuationUncertain, false);
    assert.equal(observed?.continuationPending, false);
    assert.equal(observed?.continuationCount, 1);
    assert.equal(observed?.lastReentryAt, h.iso());

    h.tick(GOAL_EXECUTION_LEASE_MS * 10);
    assert.equal(h.read()?.continuationDue, false);
});

test("GoalState accepted receipt covers only the progress epoch visible to that delivery", () => {
    const h = goalHarness("goal-causal-receipt", "Keep later progress visible");
    h.manage({ action: "update", note: "New progress after the old delivery was prepared" });
    assert.equal(h.read()?.progressEpoch, 1);
    h.reentry(0);
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    assert.equal(h.read()?.continuationDue, true);
    assert.throws(() => h.reentry(2), /progress epoch 2 is invalid for current epoch 1/u);
});

test("GoalState never exhausts an actionable Goal solely because wake attempts accumulated", () => {
    const h = goalHarness("goal-finalize", "Finalize explicitly");
    h.document.goals[0]!.continuationCount = 10;
    h.tick(GOAL_EXECUTION_LEASE_MS + 1);
    const snapshot = h.read();
    assert.equal(snapshot?.autoContinueExhausted, false);
    assert.equal(snapshot?.continuationDue, true);
});

test("GoalState bounds terminal history without removing live Goals", () => {
    let ids = 0;
    const h = goalHarness(() => `goal-${++ids}`);
    for (const ctxId of ["ctx-old", "ctx-new"]) {
        h.manage({ action: "start", objective: ctxId }, ctxId);
        h.tick(1_000);
        h.manage({ action: "stop" }, ctxId);
        h.tick(1_000);
    }
    h.manage({ action: "start", objective: "live" }, "ctx-live");
    assert.deepEqual(
        h.state.compact(h.document, 1).goals.map((goal) => goal.createdByCtxId),
        ["ctx-new", "ctx-live"],
    );
});
