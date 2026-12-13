import assert from "node:assert/strict";
import test from "node:test";

import { modelCommandAuthorized } from
    "../../../../src/extension/api/point/cli/command/Broker.ts";

const historicalDefault = ["artifact", "instance", "mcp", "secret", "skill"];
const preRecallDefault = ["artifact", "comment", "instance", "mcp", "secret", "skill"];
const memory = { extensionId: "comment", id: "memory" };
const recall = { extensionId: "recall", id: "recall" };
const web = { extensionId: "web", id: "web" };
const unrelated = { extensionId: "comment", id: "mail" };

test("install = trust authorizes every installed extension model command without mutating legacy lists", () => {
    for (const legacy of [
        undefined,
        [],
        ["artifact"],
        historicalDefault,
        preRecallDefault,
    ]) {
        assert.equal(modelCommandAuthorized(legacy, memory), true);
        assert.equal(modelCommandAuthorized(legacy, recall), true);
        assert.equal(modelCommandAuthorized(legacy, web), true);
        assert.equal(modelCommandAuthorized(legacy, unrelated), true);
    }
    assert.deepEqual(
        historicalDefault,
        ["artifact", "instance", "mcp", "secret", "skill"],
        "authorization check must not mutate legacy persisted lists",
    );
    assert.deepEqual(
        preRecallDefault,
        ["artifact", "comment", "instance", "mcp", "secret", "skill"],
        "authorization check must not mutate legacy persisted lists",
    );
});
