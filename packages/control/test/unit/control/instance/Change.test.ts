import assert from "node:assert/strict";
import test from "node:test";

import { ObjectRegistry } from "../../../../src/object/Public.ts";

test("object registry replays instance change revisions", (t) => {
    const registry = new ObjectRegistry(":memory:", { historyLimit: 4 });
    t.after(() => registry.dispose());
    const observed: Array<{ detail?: unknown; revision: number }> = [];
    registry.onChange((change) => {
        if (change.kind === "instance") {
            observed.push({ detail: change.detail, revision: change.revision });
        }
    });

    registry.notify("instance", "registry");
    registry.notify("instance", "config");

    assert.equal(registry.revision, 2);
    assert.deepEqual(observed, [
        { detail: "registry", revision: 1 },
        { detail: "config", revision: 2 },
    ]);
    const slice = registry.readChangesSince(1);
    assert.equal(slice.kind, "events");
    assert.equal(slice.latestRevision, 2);
    assert.deepEqual(
        slice.changes.map((change) => ({ detail: change.detail, revision: change.revision })),
        observed,
    );
});

test("object registry reports a bounded replay gap", (t) => {
    const registry = new ObjectRegistry(":memory:", { historyLimit: 2 });
    t.after(() => registry.dispose());
    registry.notify("instance", "registry");
    registry.notify("instance", "config");
    registry.notify("instance", "registry");

    assert.deepEqual(registry.readChangesSince(1), {
        changes: [],
        kind: "gap",
        latestRevision: 3,
        oldestAvailableRevision: 2,
    });
    const replay = registry.readChangesSince(2);
    assert.deepEqual(
        replay.kind === "events" ? replay.changes.map((change) => change.revision) : [],
        [2, 3],
    );
});
