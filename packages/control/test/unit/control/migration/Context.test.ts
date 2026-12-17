import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ContextRegistry } from "../../../../src/context/registry/index.js";

test("ContextRegistry migrates legacy v1 contexts.json into SQLite once and removes the legacy file", async () => {
    const home = await mkdtemp(join(tmpdir(), "pds-context-migration-"));
    const file = join(home, ".devshell", "control", "contexts.json");
    const date = new Date().toISOString();
    try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({
            contexts: [{
                createdAt: date,
                ctxId: "ctx-legacy-upgrade",
                environments: [{ instance: "old-host", workspace: "/workspace" }],
                expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                instance: "old-host",
                lastAccessedAt: date,
                principal: "upgrade-principal",
                status: "active",
                workspace: "/workspace",
            }],
            version: 1,
        }), "utf8");

        const reg = new ContextRegistry({ filePath: file });
        await reg.initialize();
        const [record] = await reg.list();
        assert.equal(record?.ctxId, "ctx-legacy-upgrade");
        assert.equal(record?.principal, "upgrade-principal");
        assert.deepEqual(record?.environments, [{ instance: "old-host", workspace: "/workspace" }]);
        reg.close();
        await assert.rejects(stat(file), { code: "ENOENT" });

        const reloaded = new ContextRegistry({ filePath: file });
        await reloaded.initialize();
        assert.equal((await reloaded.list())[0]?.ctxId, "ctx-legacy-upgrade");
        reloaded.close();
    } finally {
        await rm(home, { recursive: true, force: true });
    }
});
