import assert from "node:assert/strict";
import test from "node:test";
import { createTuiHarness, makeApproval, renderTuiOverlay } from "../support/TuiTestHarness.ts";

function setup() {
    const decisions: unknown[] = [];
    const harness = createTuiHarness(
        {
            onApprovalDecision: async (...args) => {
                decisions.push(args);
            },
        },
        { page: "audit" },
    );
    harness.domains.setApprovals("alpha", [makeApproval("alpha")]);
    harness.domains.setApprovals("beta", [makeApproval("beta")]);
    return { ...harness, decisions };
}

test("round3: rendered TUI approval survives Context registry replacement and dispatches the reviewed instance identity", async () => {
    const harness = setup();
    const { dispatcher, domains, store } = harness;
    await dispatcher.dispatch({
        type: "approval.open",
        instance: "alpha",
        approvalId: "same-approval",
    });
    domains.setContexts([]);
    store.setSelectedInstance("beta");
    store.setFocusScope("approvalDetail");
    const text = await renderTuiOverlay(harness);
    assert.match(text, /deploy-alpha/u);
    assert.doesNotMatch(text, /deploy-beta/u);
    store.replaceTopOverlay({
        kind: "approval",
        instance: "alpha",
        approvalId: "same-approval",
        selectedAction: "approve",
    });
    await dispatcher.dispatch({ type: "focus.activate" });
    const confirmation = await renderTuiOverlay(harness);
    assert.match(confirmation, /Confirm Approval/u);
    assert.match(confirmation, /on alpha/u);
    assert.deepEqual(harness.decisions, []);
    await dispatcher.dispatch({ type: "confirm.focus", button: "confirm" });
    await dispatcher.dispatch({ type: "confirm.accept" });
    assert.deepEqual(harness.decisions, [["alpha", "same-approval", "approve"]]);
});

test("round3: rendered TUI stale approval overlay cannot act on the matching id from another instance", async () => {
    const harness = setup();
    const { dispatcher, domains, store } = harness;
    await dispatcher.dispatch({
        type: "approval.open",
        instance: "alpha",
        approvalId: "same-approval",
    });
    domains.setApprovals("alpha", []);
    store.replaceTopOverlay({
        kind: "approval",
        instance: "alpha",
        approvalId: "same-approval",
        selectedAction: "approve",
    });
    const text = await renderTuiOverlay(harness);
    assert.match(text, /Approval is no longer pending/u);
    assert.doesNotMatch(text, /deploy-beta/u);
    await dispatcher.dispatch({ type: "focus.activate" });
    assert.deepEqual(harness.decisions, []);
    assert.equal(store.getState().interaction.overlays.length, 0);
});
