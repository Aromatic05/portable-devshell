import assert from "node:assert/strict";
import test from "node:test";

import { createIntegrationSteps } from "../acceptance/run-final-acceptance.mjs";

test("final integration includes the release smoke tests", () => {
    const names = createIntegrationSteps({ env: {} }).map((step) => step.name);
    assert.deepEqual(names, [
        "Resolve prepared Worker",
        "Real Worker smoke",
        "MCP smoke",
        "Invite enrollment smoke",
        "Reverse migration smoke",
        "Artifact share smoke",
        "Long process handoff smoke",
        "Web browser smoke",
    ]);
});
