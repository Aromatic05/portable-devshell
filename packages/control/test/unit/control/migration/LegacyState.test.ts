import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { migrateLegacyControlState } from "../../../../src/migration/LegacyState.ts";
import { ObjectRegistry, openRegistryState } from "../../../../src/object/Public.ts";

test("migrateLegacyControlState imports legacy 1.3.x files and merges without clobbering existing SQLite entries", async (t) => {
    const root = await createTestTempDirectory("legacy-state-migration");
    const controlHome = join(root, "control");
    t.after(async () => await rm(root, { force: true, recursive: true }));

    await mkdir(join(controlHome, "reverse"), { recursive: true });
    await mkdir(join(controlHome, "extensions"), { recursive: true });
    await mkdir(join(controlHome, "artifacts", "shares"), { recursive: true });

    const reverseFile = join(controlHome, "reverse", "reverse-mac.json");
    await writeFile(
        reverseFile,
        JSON.stringify({
            enrollmentState: "enrolled",
            instance: "reverse-mac",
            tokenHash: "abc123",
            version: 1,
        }),
    );

    const extRegistryFile = join(controlHome, "extensions", "registry.json");
    await writeFile(
        extRegistryFile,
        JSON.stringify({
            extensions: {
                access: {
                    enabled: true,
                    selectedGeneration: "v0.1.0-old",
                },
                web: {
                    enabled: true,
                    selectedGeneration: "v0.1.0-web",
                },
            },
            schemaVersion: 1,
        }),
    );

    const shareFile = join(controlHome, "artifacts", "shares", "share-1.json");
    await writeFile(
        shareFile,
        JSON.stringify({
            result: { shareId: "share-1" },
            version: 1,
        }),
    );

    const registry = new ObjectRegistry(join(controlHome, "control.sqlite3"));
    t.after(() => registry.dispose());

    // Simulate a database that already initialized builtins and an empty reverse map.
    openRegistryState(registry, "/network/reverse/credentials", "network.reverse.credentials", {});
    openRegistryState(registry, "/extensions/registry", "extensions.registry", {
        extensions: {
            access: { enabled: true, selectedGeneration: "v0.2.0-new" },
        },
        schemaVersion: 1,
    });

    await migrateLegacyControlState(controlHome, registry);

    const reverseState = registry.getState<Record<string, { enrollmentState: string }>>(
        "/network/reverse/credentials",
    );
    assert.equal(reverseState?.get()["reverse-mac"]?.enrollmentState, "enrolled");
    assert.equal(existsSync(reverseFile), false);

    const extState = registry.getState<{
        extensions: Record<string, { selectedGeneration?: string }>;
    }>("/extensions/registry");
    // Existing 0.2.0 builtin entry is preserved; missing optional extension is imported.
    assert.equal(extState?.get().extensions.access?.selectedGeneration, "v0.2.0-new");
    assert.equal(extState?.get().extensions.web?.selectedGeneration, "v0.1.0-web");
    assert.equal(existsSync(extRegistryFile), false);

    const artifactState = registry.getState<{ shares: Record<string, unknown> }>(
        "/artifacts/state",
    );
    assert.ok(artifactState?.get().shares["share-1"] !== undefined);
    assert.equal(existsSync(shareFile), false);
});
