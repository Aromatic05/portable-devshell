import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GoalViewModel, createTaskTransport } from "@portable-devshell/shared";
import { round4Goal, startRound4Peer } from "../../../web/test/support/Round4Harness.ts";
import {
    deferred,
    makeApproval,
    renderTuiOverlay,
    renderTuiScreen,
    round4Tui,
} from "../support/TuiTestHarness.ts";

async function withGoalPeer(
    prefix: string,
    wrapTransport: (
        instance: string,
        transport: ReturnType<typeof createTaskTransport>,
    ) => ReturnType<typeof createTaskTransport> = (_i, t) => t,
    run?: (ctx: {
        peer: Awaited<ReturnType<typeof startRound4Peer>>;
        goals: GoalViewModel;
        harness: ReturnType<typeof round4Tui>;
    }) => Promise<void>,
) {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    const peer = await startRound4Peer(join(directory, "goals.sqlite"));
    const goals = new GoalViewModel({
        refreshDelayMs: 0,
        transport: (instance) =>
            wrapTransport(instance, createTaskTransport(peer.endpoint, instance)),
    });
    const harness = round4Tui();
    Object.assign(harness.domains.domains, { goals });
    harness.store.setSelectedPage("goals");
    try {
        await run?.({ peer, goals, harness });
    } finally {
        goals.close();
        await peer.close();
        await rm(directory, { recursive: true, force: true });
    }
}

// Reentrant dispatch uses microtask barriers and deferred futures, never sleeps.
test("round4: rendered Delete confirmation serializes repeated accept and unlocks after exact error", async () => {
    const pending = deferred<void>();
    const entered = deferred<void>();
    const calls: unknown[] = [];
    const harness = round4Tui({
        onInstanceDangerAction: async (...args) => {
            calls.push(args);
            entered.resolve();
            await pending.promise;
        },
    });
    await harness.confirm();
    const first = harness.dispatcher.dispatch({ type: "confirm.accept" });
    await entered.promise;
    await harness.dispatcher.dispatch({ type: "confirm.accept" });
    await harness.dispatcher.dispatch({ type: "confirm.cancel" });
    assert.equal(harness.top()?.kind, "confirmation");
    assert.equal((harness.top() as { busy: boolean }).busy, true);
    assert.match(await renderTuiOverlay(harness), /Working/u);
    assert.deepEqual(calls, [["delete", "alpha"]]);
    pending.reject(new Error("Delete alpha refused: active checkpoint 42"));
    await first;
    const text = await renderTuiOverlay(harness);
    assert.match(text, /Delete alpha refused: active checkpoint 42/u);
    assert.equal((harness.top() as { busy: boolean }).busy, false);
    await harness.dispatcher.dispatch({ type: "confirm.cancel" });
    assert.equal(harness.top(), undefined);
});

test("round4: Delete approval stays pinned to reviewed instance while selected instance changes", async () => {
    const pending = deferred<void>();
    const entered = deferred<void>();
    const calls: unknown[] = [];
    const harness = round4Tui({
        onInstanceDangerAction: async (...args) => {
            calls.push(args);
            entered.resolve();
            await pending.promise;
        },
    });
    await harness.confirm();
    harness.store.setSelectedInstance("beta");
    assert.match(await renderTuiOverlay(harness), /Delete alpha/u);
    const accepted = harness.dispatcher.dispatch({ type: "confirm.accept" });
    await entered.promise;
    assert.deepEqual(calls, [["delete", "alpha"]]);
    pending.resolve();
    await accepted;
    assert.equal(harness.top(), undefined);
    assert.equal(harness.store.getState().ui.selectedInstance, "beta");
});

test("round4: rendered approval decision failure leaves review available after registry refresh", async () => {
    const pending = deferred<void>();
    const entered = deferred<void>();
    const harness = round4Tui({
        onApprovalDecision: async () => {
            entered.resolve();
            await pending.promise;
        },
    });
    harness.domains.setApprovals("alpha", [
        makeApproval("alpha", {
            approvalId: "approval-a",
            callId: "call-a",
            ctxId: "ctx-old",
            reason: "Review deploy",
        }),
    ]);
    await harness.dispatcher.dispatch({
        type: "approval.open",
        instance: "alpha",
        approvalId: "approval-a",
    });
    harness.store.replaceTopOverlay({
        kind: "approval",
        instance: "alpha",
        approvalId: "approval-a",
        selectedAction: "approve",
    });
    harness.store.setFocusScope("approvalDetail");
    await harness.dispatcher.dispatch({ type: "focus.activate" });
    await harness.dispatcher.dispatch({ type: "confirm.focus", button: "confirm" });
    const accepted = harness.dispatcher.dispatch({ type: "confirm.accept" });
    await entered.promise;
    harness.domains.setContexts([]);
    harness.store.setSelectedInstance("beta");
    pending.reject(new Error("Approval policy rejected revision 11"));
    await accepted;
    assert.match(await renderTuiOverlay(harness), /Approval policy rejected revision 11/u);
    await harness.dispatcher.dispatch({ type: "confirm.cancel" });
    assert.match(await renderTuiOverlay(harness), /deploy-alpha/u);
    assert.equal(harness.top()?.kind, "approval");
});

test("round4: canceling an idle Delete confirmation never invokes the destructive operation", async () => {
    const calls: unknown[] = [];
    const harness = round4Tui({
        onInstanceDangerAction: async (...args) => {
            calls.push(args);
        },
    });
    await harness.confirm();
    await harness.dispatcher.dispatch({ type: "confirm.focus", button: "cancel" });
    await harness.dispatcher.dispatch({ type: "confirm.accept" });
    assert.equal(harness.top(), undefined);
    assert.deepEqual(calls, []);
});

test("round4: rendered TUI Goal consumes durable authoritative revisions from framed stream", async () => {
    await withGoalPeer("round4-tui-goal-", undefined, async ({ peer, goals, harness }) => {
        await peer.put("alpha", "goals", { goals: [round4Goal(7)], lastSeq: 0 });
        await goals.load("alpha");
        const box = harness.model().boxes.find((candidate) => candidate.id === "goal:goal-alpha");
        assert.ok(box);
        harness.store.toggleExpanded(box.expandedKey);
        assert.match(await renderTuiScreen(harness), /Revision.*7/u);
        const changed = new Promise<void>((resolve) => {
            const unsubscribe = goals.subscribe(() => {
                if (goals.state.instances.alpha?.goals[0]?.revision !== 8) return;
                unsubscribe();
                resolve();
            });
        });
        await peer.put(
            "alpha",
            "goals",
            { goals: [round4Goal(8, "completed")], lastSeq: 1 },
            { instanceName: "alpha", seq: 1, type: "goal.updated", at: "2026-10-20T00:01:00Z" },
        );
        await changed;
        const text = await renderTuiScreen(harness);
        assert.match(text, /Revision.*8/u);
        assert.match(text, /completed/u);
        assert.doesNotMatch(text, /steps/u);
        assert.equal(
            harness.model().boxes.find((candidate) => candidate.id === box.id)?.disabled,
            undefined,
        );
    });
});

test("round4: late alpha Goal refresh does not replace selected beta authoritative render", async () => {
    const pending = deferred<void>();
    const entered = deferred<void>();
    try {
        await withGoalPeer(
            "round4-tui-switch-",
            (instance, transport) => ({
                ...transport,
                getGoals: async () => {
                    const snapshot = await transport.getGoals();
                    if (instance === "alpha") {
                        entered.resolve();
                        await pending.promise;
                    }
                    return snapshot;
                },
            }),
            async ({ peer, goals, harness }) => {
                await peer.put("alpha", "goals", { goals: [round4Goal(9)], lastSeq: 1 });
                await peer.put("beta", "goals", {
                    goals: [{ ...round4Goal(12), objective: "Review beta checkpoint" }],
                    lastSeq: 0,
                });
                const alpha = goals.load("alpha");
                await entered.promise;
                harness.store.setSelectedInstance("beta");
                await goals.load("beta");
                assert.match(await renderTuiScreen(harness), /Review beta checkpoint/u);
                pending.resolve();
                await alpha;
                const text = await renderTuiScreen(harness);
                assert.match(text, /Review beta checkpoint/u);
                assert.doesNotMatch(text, /Verify round4 persistence/u);
                assert.equal(harness.store.getState().ui.selectedInstance, "beta");
                assert.equal(goals.state.instances.alpha?.goals[0]?.revision, 9);
                assert.equal(goals.state.instances.beta?.goals[0]?.revision, 12);
            },
        );
    } finally {
        pending.resolve();
    }
});
