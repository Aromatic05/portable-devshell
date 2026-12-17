import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import { ArtifactRecordStore } from "../../../../src/artifact/RecordStore.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

test("artifact record store persists and reloads shares in SQLite", async (t) => {
    const root = await createTestTempDirectory("artifact-records-");
    t.after(() => rm(root, { force: true, recursive: true }));

    const store = new ArtifactRecordStore(root);
    await store.initialize();
    await store.persistShare({
        authorityInstance: "alpha",
        payloadClosed: false,
        payloadId: "p1",
        result: { shareId: "s1", state: "active" } as never,
        sourceInstance: "alpha",
        token: "tok",
        version: 1,
    });
    store.dispose();

    const reopened = new ArtifactRecordStore(root);
    t.after(() => reopened.dispose());
    await reopened.initialize();
    const shares = await reopened.loadShares();
    assert.deepEqual(shares.map((s) => s.result.shareId), ["s1"]);
});
