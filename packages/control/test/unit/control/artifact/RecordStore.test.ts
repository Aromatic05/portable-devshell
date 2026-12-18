import assert from "node:assert/strict";
import { join } from "node:path";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import test from "node:test";

import { ArtifactRecordStore } from "../../../../src/artifact/RecordStore.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";

test("artifact record store persists and reloads shares in SQLite", async (t) => {
    const root = await createTestTempDirectory("artifact-records-");
    const database = join(root, "control.sqlite3");
    const registry = new ObjectRegistry(database);
    const store = new ArtifactRecordStore(registry);
    await store.persistShare({
        authorityInstance: "alpha",
        payloadClosed: false,
        payloadId: "p1",
        result: { shareId: "s1", state: "active" } as never,
        sourceInstance: "alpha",
        token: "tok",
        version: 1,
    });
    registry.dispose();
    const reopened = new ArtifactRecordStore(createTestObjectRegistry(t, database));
    const shares = await reopened.loadShares();
    assert.deepEqual(
        shares.map((s) => s.result.shareId),
        ["s1"],
    );
});
