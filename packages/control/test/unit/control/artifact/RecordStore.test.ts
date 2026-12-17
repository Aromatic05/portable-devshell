import assert from "node:assert/strict";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ArtifactRecordStore } from "../../../../src/artifact/RecordStore.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

test("artifact record store migrates valid legacy JSON into SQLite while skipping corrupt files", async (t) => {
    const root = await createTestTempDirectory("artifact-records-");
    t.after(() => rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "shares"), { recursive: true });
    await writeFile(join(root, "shares", "corrupt.json"), "{");
    await writeFile(join(root, "shares", "s1.json"), JSON.stringify({
        authorityInstance: "alpha",
        payloadClosed: false,
        payloadId: "p1",
        result: { shareId: "s1", state: "active" },
        sourceInstance: "alpha",
        token: "tok",
        version: 1,
    }));

    const store = new ArtifactRecordStore(root);
    t.after(() => store.dispose());
    await store.initialize();
    const shares = await store.loadShares();
    assert.deepEqual(shares.map((s) => s.result.shareId), ["s1"]);
    await assert.rejects(stat(join(root, "shares", "s1.json")), { code: "ENOENT" });
});
