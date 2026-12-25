import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import { McpProfileStore, validateMcpProfile } from "../../src/builtin/McpProfileStore.ts";

test("MCP profile store persists validated profiles atomically and sorts them", async (t) => {
    const root = await createTestTempDirectory("mcp-profile-store");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const store = new McpProfileStore(root);

    await store.add(validateMcpProfile("zeta", "https://example.com/mcp#ignored"));
    await store.add(validateMcpProfile("alpha", "http://127.0.0.1:3000/mcp"));

    assert.deepEqual(await store.list(), [
        { name: "alpha", url: "http://127.0.0.1:3000/mcp" },
        { name: "zeta", url: "https://example.com/mcp" },
    ]);
    assert.deepEqual(await store.get("alpha"), {
        name: "alpha",
        url: "http://127.0.0.1:3000/mcp",
    });
    await assert.rejects(
        store.add(validateMcpProfile("alpha", "https://other.example/mcp")),
        /already exists/u,
    );
    assert.deepEqual(await store.remove("zeta"), {
        name: "zeta",
        url: "https://example.com/mcp",
    });
    await assert.rejects(store.remove("missing"), /does not exist/u);

    const persisted = JSON.parse(await readFile(join(root, "profiles.json"), "utf8"));
    assert.deepEqual(persisted, {
        profiles: [{ name: "alpha", url: "http://127.0.0.1:3000/mcp" }],
        version: 1,
    });
    if (process.platform !== "win32") {
        assert.equal((await stat(join(root, "profiles.json"))).mode & 0o777, 0o600);
    }
});

test("MCP profiles reject unsafe identities, schemes, and embedded credentials", () => {
    assert.throws(
        () => validateMcpProfile("../escape", "https://example.com/mcp"),
        /profile name/u,
    );
    assert.throws(() => validateMcpProfile("demo", "file:///tmp/server"), /http or https/u);
    assert.throws(
        () => validateMcpProfile("demo", "https://user:pass@example.com/mcp"),
        /must not embed credentials/u,
    );
    assert.throws(
        () =>
            validateMcpProfile("demo", "https://example.com/mcp", {
                headers: { "bad header": "x" },
            }),
        /header name/u,
    );
    for (const reserved of ["Host", "content-type", "Accept", "MCP-Session-Id", "__proto__"]) {
        const headers = Object.defineProperty({}, reserved, {
            enumerable: true,
            value: "x",
        }) as Record<string, string>;
        assert.throws(
            () => validateMcpProfile("demo", "https://example.com/mcp", { headers }),
            /invalid or reserved/u,
        );
    }
    assert.throws(
        () =>
            validateMcpProfile("demo", "https://example.com/mcp", {
                headers: { Authorization: "a", authorization: "b" },
            }),
        /duplicated/u,
    );
    for (const badValue of ["a\r\nb", "a\x00b", "a\x1fb", "a\x7fb", "Bearer 中文"]) {
        assert.throws(
            () =>
                validateMcpProfile("demo", "https://example.com/mcp", {
                    headers: { Authorization: badValue },
                }),
            /value is invalid/u,
        );
    }
    assert.throws(
        () => validateMcpProfile("demo", "https://example.com/mcp", { timeoutMs: 0 }),
        /timeoutMs/u,
    );
});

test("MCP profile store persists optional headers/timeoutMs and supports update", async (t) => {
    const root = await createTestTempDirectory("mcp-profile-update");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const store = new McpProfileStore(root);

    await store.add(
        validateMcpProfile("ops", "https://example.com/mcp", {
            headers: { Authorization: "Bearer tok-1" },
            timeoutMs: 15_000,
        }),
    );
    assert.deepEqual(await store.get("ops"), {
        headers: { Authorization: "Bearer tok-1" },
        name: "ops",
        timeoutMs: 15_000,
        url: "https://example.com/mcp",
    });

    const updated = await store.update("ops", {
        headers: { "X-Api-Key": "k2" },
        timeoutMs: 5_000,
        url: "https://updated.example/mcp",
    });
    assert.deepEqual(updated, {
        headers: { "X-Api-Key": "k2" },
        name: "ops",
        timeoutMs: 5_000,
        url: "https://updated.example/mcp",
    });

    const cleared = await store.update("ops", { headers: null, timeoutMs: null });
    assert.deepEqual(cleared, { name: "ops", url: "https://updated.example/mcp" });
    await assert.rejects(store.update("missing", { timeoutMs: 1000 }), /does not exist/u);
});
