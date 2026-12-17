import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ObjectRegistry } from "../../../src/object/Public.js";

test("shared-resource TOML CAS serializes writes and failed commit publishes nothing", async (t) => {
    const registry = new ObjectRegistry();
    t.after(() => registry.dispose());
    let rejectCommit!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { rejectCommit = fail; });
    const first = registry.state<number>("/config/a", "a", 1, { commit: () => pending, kind: "toml", resource: "config.toml" });
    const second = registry.state<number>("/config/b", "b", 1, { commit: async () => {}, kind: "toml", resource: "config.toml" });

    const before = registry.revision;
    const write = first.cas(1, () => 2);
    const queued = second.update((value) => value + 1);
    await Promise.resolve();
    assert.equal(first.get(), 1);
    assert.equal(second.get(), 1);

    rejectCommit(new Error("write failed"));
    await assert.rejects(write, /write failed/);
    assert.equal(await queued, 2);
    await assert.rejects(second.cas(1, () => 3), /Stale revision/);
    assert.equal(first.get(), 1);
    assert.equal(second.get(), 2);
    assert.equal(registry.revision, before + 1);
});

test("secret-ephemeral nodes stay strictly in memory and wipe when parent context is removed", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "registry-secret-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const file = join(dir, "control.sqlite3");
    const registry = new ObjectRegistry(file);
    const instanceId = "00000000-0000-4000-8000-0000000000aa";
    registry.upsertInstance({ enabled: true, id: instanceId, name: "box", provider: "local", remoteAcl: [] });
    registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: instanceId });

    const secret = registry.state("/contexts/ctx-1/secrets", "context.secrets", { token: "top-secret" }, "secret-ephemeral", { ownerCtxId: "ctx-1" });
    assert.equal(registry.getState("/contexts/ctx-1/secrets"), undefined);
    assert.deepEqual(secret.get(), { token: "top-secret" });

    registry.removeContext("ctx-1");
    assert.throws(() => secret.get(), /Removed object/);
    registry.dispose();

    const reopened = new ObjectRegistry(file);
    t.after(() => reopened.dispose());
    assert.deepEqual(reopened.listStoredByPrefix("/contexts"), []);
});

test("evicted stream keeps high-water mark across restart and rename; replacement is isolated", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "registry-stream-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const file = join(dir, "control.sqlite3");
    const quota = { maxAgeMs: 10_000, maxBytes: 500, maxEntries: 1 };

    const registry = new ObjectRegistry(file);
    const state = registry.state("/a", "test", { count: 0 }, "sqlite");
    await state.update(() => ({ count: 1 }));
    const events = registry.stream("/a/events", "log", "one", quota);
    events.append("fault", "error", null);
    events.append("recovered", "info", null);
    registry.sweep();
    assert.equal(events.read({ fromSeq: 1 }).gap, true);
    assert.deepEqual(events.read().events.map((entry) => entry.type), ["recovered"]);
    registry.sweep(Date.now() + 20_000);
    registry.dispose();

    const restored = new ObjectRegistry(file);
    t.after(() => restored.dispose());
    const saved = restored.state("/a", "test", { count: 0 }, "sqlite");
    assert.equal(saved.uuid, state.uuid);
    assert.deepEqual(saved.get(), { count: 1 });

    const newAtOldPath = restored.stream("/a/events", "log", "new", quota);
    assert.equal(newAtOldPath.append("other", "info", null), 1);

    const renamed = restored.stream("/b/events", "log", "one", quota);
    assert.equal(renamed.read({ fromSeq: 2 }).gap, true);
    assert.equal(renamed.append("connected", "info", null), 3);
    assert.deepEqual(newAtOldPath.read().events.map((entry) => entry.type), ["other"]);

    restored.removeControlObject("/b/events");
    const replacement = restored.stream("/b/events", "log", "two", quota);
    assert.deepEqual(replacement.read().events, []);
    assert.equal(replacement.append("new", "info", null), 1);
});
