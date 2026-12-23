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

test("migrateLegacyControlState migrates extension configs (including empty-default backfill), reverse invites, reverse migration, and cleanup debt", async (t) => {
    const root = await createTestTempDirectory("legacy-state-4stores");
    const controlHome = join(root, "control");
    t.after(async () => await rm(root, { force: true, recursive: true }));

    await mkdir(join(controlHome, "extensions", "state", "access"), { recursive: true });
    await mkdir(join(controlHome, "extensions", "state", "custom"), { recursive: true });
    await mkdir(join(controlHome, "extensions", "state", "preserved"), { recursive: true });
    await mkdir(join(controlHome, "reverse", "invites"), { recursive: true });

    const accessCfgFile = join(controlHome, "extensions", "state", "access", "config.json");
    await writeFile(
        accessCfgFile,
        JSON.stringify({ endpoints: [{ id: "legacy-ep", listenPort: 9999 }] }),
    );
    const customCfgFile = join(controlHome, "extensions", "state", "custom", "config.json");
    await writeFile(customCfgFile, JSON.stringify({ mode: "strict" }));
    const preservedCfgFile = join(controlHome, "extensions", "state", "preserved", "config.json");
    await writeFile(preservedCfgFile, JSON.stringify({ mode: "legacy" }));

    const inviteFile = join(controlHome, "reverse", "invites", "inv-legacy.json");
    await writeFile(
        inviteFile,
        JSON.stringify({
            codeHash: "hash-legacy",
            codePrefix: "inv_legacy",
            createdAt: "2026-01-01T00:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2026-12-31T00:00:00.000Z",
            inviteId: "inv-legacy",
            maxUses: 1,
            revoked: false,
            usedCount: 0,
            version: 1,
        }),
    );

    const migrationFile = join(controlHome, "reverse", "migration.json");
    await writeFile(
        migrationFile,
        JSON.stringify({
            directive: {
                completedInstances: [],
                controllerUrl: "https://new-control.example.com",
                createdAt: "2026-01-01T00:00:00.000Z",
                failedInstances: {},
                migrationId: "mig-1",
            },
            version: 1,
        }),
    );

    const debtFile = join(controlHome, "lifecycle-cleanup.json");
    await writeFile(
        debtFile,
        JSON.stringify([
            {
                generationId: "gen-legacy-1",
                instance: { name: "old-box", provider: "local" },
                operation: "delete",
            },
        ]),
    );

    const registry = new ObjectRegistry(join(controlHome, "control.sqlite3"));
    t.after(() => registry.dispose());

    // Simulate a 1.4.0 first run that wrote empty default { endpoints: [] } for access
    // and non-empty config for preserved.
    openRegistryState(registry, "/config/extensions/access", "config.extension", { endpoints: [] });
    openRegistryState(registry, "/config/extensions/preserved", "config.extension", {
        mode: "new-140",
    });

    await migrateLegacyControlState(controlHome, registry);

    // access backfilled from legacy config.json over empty default
    assert.deepEqual(registry.getState("/config/extensions/access")?.get(), {
        endpoints: [{ id: "legacy-ep", listenPort: 9999 }],
    });
    assert.equal(existsSync(accessCfgFile), false);

    // custom imported freshly
    assert.deepEqual(registry.getState("/config/extensions/custom")?.get(), { mode: "strict" });
    assert.equal(existsSync(customCfgFile), false);

    // preserved non-empty SQLite config NOT overwritten
    assert.deepEqual(registry.getState("/config/extensions/preserved")?.get(), {
        mode: "new-140",
    });
    assert.equal(existsSync(preservedCfgFile), false);

    // reverse invites migrated
    const invites = registry.getState<Record<string, { codeHash: string }>>(
        "/network/reverse/invites",
    );
    assert.equal(invites?.get()["inv-legacy"]?.codeHash, "hash-legacy");
    assert.equal(existsSync(inviteFile), false);

    // reverse migration directive migrated
    const migration = registry.getState<{ controllerUrl: string; migrationId: string } | null>(
        "/network/reverse/migration",
    );
    assert.equal(migration?.get()?.migrationId, "mig-1");
    assert.equal(migration?.get()?.controllerUrl, "https://new-control.example.com");
    assert.equal(existsSync(migrationFile), false);

    // lifecycle cleanup debt migrated
    const debts =
        registry.getState<Record<string, { instance: { name: string }; operation: string }>>(
            "/instances/cleanup-debt",
        );
    assert.equal(debts?.get()["gen-legacy-1"]?.instance.name, "old-box");
    assert.equal(debts?.get()["gen-legacy-1"]?.operation, "delete");
    assert.equal(existsSync(debtFile), false);

    // lifecycle cleanup debt file with an invalid entry is NOT deleted
    await writeFile(
        debtFile,
        JSON.stringify([
            {
                generationId: "gen-legacy-2",
                instance: { name: "good-box", provider: "local" },
                operation: "delete",
            },
            { invalid: true },
        ]),
    );
    await migrateLegacyControlState(controlHome, registry);
    assert.equal(debts?.get()["gen-legacy-2"]?.instance.name, "good-box");
    assert.equal(existsSync(debtFile), true);
});

test("preflightControlUpdate honors PORTABLE_DEVSHELL_HOME when homeDirectory is omitted and lets explicit homeDirectory win", async (t) => {
    const { preflightControlUpdate } = await import("../../../../src/migration/Control.ts");
    const root = await createTestTempDirectory("preflight-devshell-home");
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const isolatedHome = join(root, "isolated-home");
    const customDevshellHome = join(root, "custom-devshell-home");
    const brokenDevshellHome = join(root, "broken-devshell-home");
    const xdgDataHome = join(root, "xdg-data");

    const genDir = join(xdgDataHome, "portable-devshell", "extensions", "demo", "g1");
    await mkdir(genDir, { recursive: true });
    await writeFile(
        join(genDir, "devshell-extension.json"),
        JSON.stringify({
            activation: "lazy",
            apiVersion: "6.0.0",
            capabilities: [],
            entry: "index.js",
            extensions: {},
            hostDependencies: {},
            id: "demo",
            name: "Demo",
            schemaVersion: "2.0.0",
            version: "1.0.0",
        }),
    );

    // 1. When homeDirectory is undefined (as installers pass when PORTABLE_DEVSHELL_HOME is set),
    // preflightControlUpdate inspects $PORTABLE_DEVSHELL_HOME across config, audit, and extensions.
    await mkdir(join(customDevshellHome, "control", "extensions"), { recursive: true });
    await writeFile(
        join(customDevshellHome, "control", "extensions", "registry.json"),
        JSON.stringify({
            extensions: {
                demo: { enabled: true, selectedGeneration: "g1" },
            },
            schemaVersion: 1,
        }),
    );
    const viaEnv = await preflightControlUpdate({
        environment: {
            ...process.env,
            PORTABLE_DEVSHELL_HOME: customDevshellHome,
            XDG_DATA_HOME: xdgDataHome,
        },
    });
    assert.equal(viaEnv.extensions.checkedGenerations, 1);
    assert.equal(viaEnv.migration.required, false);

    // 2. When an explicit homeDirectory IS provided, it always wins over PORTABLE_DEVSHELL_HOME
    // (preserving ControlPathHome's isolation contract for tests and callers).
    await mkdir(join(brokenDevshellHome, "control"), { recursive: true });
    await writeFile(join(brokenDevshellHome, "control", "config.toml"), "invalid = [[[\n");
    await mkdir(join(isolatedHome, ".devshell", "control", "extensions"), { recursive: true });
    await writeFile(
        join(isolatedHome, ".devshell", "control", "extensions", "registry.json"),
        JSON.stringify({
            extensions: {
                demo: { enabled: true, selectedGeneration: "g1" },
            },
            schemaVersion: 1,
        }),
    );
    const viaExplicitHome = await preflightControlUpdate({
        environment: {
            ...process.env,
            PORTABLE_DEVSHELL_HOME: brokenDevshellHome,
            XDG_DATA_HOME: xdgDataHome,
        },
        homeDirectory: isolatedHome,
    });
    assert.equal(viaExplicitHome.extensions.checkedGenerations, 1);
    assert.equal(viaExplicitHome.migration.required, false);
});

test("purging an extension removes /config/extensions/<id> from SQLite even when not opened in memory", async (t) => {
    const root = await createTestTempDirectory("purge-ext-sqlite-config");
    const dbPath = join(root, "control.sqlite3");
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const writer = new ObjectRegistry(dbPath);
    openRegistryState(writer, "/config/extensions/demo", "config.extension", { flag: true });
    writer.dispose();

    // Simulate a fresh process where /config/extensions/demo was never opened before purge.
    const reader = new ObjectRegistry(dbPath);
    t.after(() => reader.dispose());
    const configPath = "/config/extensions/demo";
    assert.equal(reader.getState(configPath), undefined);
    assert.equal(reader.hasStored(configPath), true);
    if (!reader.removeControlObject(configPath) && reader.hasStored(configPath)) {
        reader.ensureState(configPath, "config.extension", null, "sqlite");
        reader.removeControlObject(configPath);
    }
    assert.equal(reader.hasStored(configPath), false);

    // Reopen SQLite and confirm the row is permanently removed.
    const verify = new ObjectRegistry(dbPath);
    t.after(() => verify.dispose());
    assert.equal(verify.hasStored(configPath), false);
});
