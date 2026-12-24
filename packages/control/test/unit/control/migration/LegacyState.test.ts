import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { preflightControlUpdate } from "../../../../src/migration/Control.ts";
import { migrateLegacyControlState } from "../../../../src/migration/LegacyState.ts";
import { ObjectRegistry, openRegistryState } from "../../../../src/object/Public.ts";

const writeJson = async (filePath: string, value: unknown) => {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(value));
    return filePath;
};

test("migrateLegacyControlState imports legacy 1.3.x files and merges without clobbering existing SQLite entries", async (t) => {
    const root = await createTestTempDirectory("legacy-state-migration");
    const controlHome = join(root, "control");
    t.after(() => rm(root, { force: true, recursive: true }));

    const reverseFile = await writeJson(join(controlHome, "reverse/reverse-mac.json"), {
        enrollmentState: "enrolled",
        instance: "reverse-mac",
        tokenHash: "abc123",
        version: 1,
    });
    const extRegistryFile = await writeJson(join(controlHome, "extensions/registry.json"), {
        extensions: {
            access: { enabled: true, selectedGeneration: "v0.1.0-old" },
            web: { enabled: true, selectedGeneration: "v0.1.0-web" },
        },
        schemaVersion: 1,
    });
    const shareFile = await writeJson(join(controlHome, "artifacts/shares/share-1.json"), {
        result: { shareId: "share-1" },
        version: 1,
    });

    const registry = new ObjectRegistry(join(controlHome, "control.sqlite3"));
    t.after(() => registry.dispose());
    openRegistryState(registry, "/network/reverse/credentials", "network.reverse.credentials", {});
    openRegistryState(registry, "/extensions/registry", "extensions.registry", {
        extensions: { access: { enabled: true, selectedGeneration: "v0.2.0-new" } },
        schemaVersion: 1,
    });

    await migrateLegacyControlState(controlHome, registry);

    assert.equal(
        registry
            .getState<Record<string, { enrollmentState: string }>>("/network/reverse/credentials")
            ?.get()["reverse-mac"]?.enrollmentState,
        "enrolled",
    );
    const extState = registry.getState<{
        extensions: Record<string, { selectedGeneration?: string }>;
    }>("/extensions/registry");
    assert.deepEqual(
        [
            extState?.get().extensions.access?.selectedGeneration,
            extState?.get().extensions.web?.selectedGeneration,
        ],
        ["v0.2.0-new", "v0.1.0-web"],
    );
    assert.ok(
        registry.getState<{ shares: Record<string, unknown> }>("/artifacts/state")?.get().shares[
            "share-1"
        ] !== undefined,
    );
    for (const file of [reverseFile, extRegistryFile, shareFile]) {
        assert.equal(existsSync(file), false);
    }
});

test("migrateLegacyControlState migrates extension configs (including empty-default backfill), reverse invites, reverse migration, and cleanup debt", async (t) => {
    const root = await createTestTempDirectory("legacy-state-4stores");
    const controlHome = join(root, "control");
    t.after(() => rm(root, { force: true, recursive: true }));

    const files = await Promise.all([
        writeJson(join(controlHome, "extensions/state/access/config.json"), {
            endpoints: [{ id: "legacy-ep", listenPort: 9999 }],
        }),
        writeJson(join(controlHome, "extensions/state/custom/config.json"), { mode: "strict" }),
        writeJson(join(controlHome, "extensions/state/preserved/config.json"), { mode: "legacy" }),
        writeJson(join(controlHome, "reverse/invites/inv-legacy.json"), {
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
        writeJson(join(controlHome, "reverse/migration.json"), {
            directive: {
                completedInstances: [],
                controllerUrl: "https://new-control.example.com",
                createdAt: "2026-01-01T00:00:00.000Z",
                failedInstances: {},
                migrationId: "mig-1",
            },
            version: 1,
        }),
        writeJson(join(controlHome, "lifecycle-cleanup.json"), [
            {
                generationId: "gen-legacy-1",
                instance: { name: "old-box", provider: "local" },
                operation: "delete",
            },
        ]),
    ]);
    const debtFile = files[5]!;

    const registry = new ObjectRegistry(join(controlHome, "control.sqlite3"));
    t.after(() => registry.dispose());
    openRegistryState(registry, "/config/extensions/access", "config.extension", { endpoints: [] });
    openRegistryState(registry, "/config/extensions/preserved", "config.extension", {
        mode: "new-140",
    });

    await migrateLegacyControlState(controlHome, registry);

    assert.deepEqual(registry.getState("/config/extensions/access")?.get(), {
        endpoints: [{ id: "legacy-ep", listenPort: 9999 }],
    });
    assert.deepEqual(registry.getState("/config/extensions/custom")?.get(), { mode: "strict" });
    assert.deepEqual(registry.getState("/config/extensions/preserved")?.get(), { mode: "new-140" });
    assert.equal(
        registry.getState<Record<string, { codeHash: string }>>("/network/reverse/invites")?.get()[
            "inv-legacy"
        ]?.codeHash,
        "hash-legacy",
    );
    const mig = registry
        .getState<{ controllerUrl: string; migrationId: string } | null>(
            "/network/reverse/migration",
        )
        ?.get();
    assert.deepEqual(
        [mig?.migrationId, mig?.controllerUrl],
        ["mig-1", "https://new-control.example.com"],
    );
    const debts =
        registry.getState<Record<string, { instance: { name: string }; operation: string }>>(
            "/instances/cleanup-debt",
        );
    assert.deepEqual(
        [debts?.get()["gen-legacy-1"]?.instance.name, debts?.get()["gen-legacy-1"]?.operation],
        ["old-box", "delete"],
    );
    for (const file of files) assert.equal(existsSync(file), false);

    // Invalid entry keeps debt file on disk while still importing valid entries
    await writeJson(debtFile, [
        {
            generationId: "gen-legacy-2",
            instance: { name: "good-box", provider: "local" },
            operation: "delete",
        },
        { invalid: true },
    ]);
    await migrateLegacyControlState(controlHome, registry);
    assert.equal(debts?.get()["gen-legacy-2"]?.instance.name, "good-box");
    assert.equal(existsSync(debtFile), true);
});

test("preflightControlUpdate honors PORTABLE_DEVSHELL_HOME when homeDirectory is omitted and lets explicit homeDirectory win", async (t) => {
    const root = await createTestTempDirectory("preflight-devshell-home");
    t.after(() => rm(root, { force: true, recursive: true }));

    const isolatedHome = join(root, "isolated-home");
    const customDevshellHome = join(root, "custom-devshell-home");
    const brokenDevshellHome = join(root, "broken-devshell-home");
    const xdgDataHome = join(root, "xdg-data");

    await writeJson(
        join(xdgDataHome, "portable-devshell/extensions/demo/g1/devshell-extension.json"),
        {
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
        },
    );
    const extReg = {
        extensions: { demo: { enabled: true, selectedGeneration: "g1" } },
        schemaVersion: 1,
    };
    await writeJson(join(customDevshellHome, "control/extensions/registry.json"), extReg);
    const viaEnv = await preflightControlUpdate({
        environment: {
            ...process.env,
            PORTABLE_DEVSHELL_HOME: customDevshellHome,
            XDG_DATA_HOME: xdgDataHome,
        },
    });
    assert.deepEqual([viaEnv.extensions.checkedGenerations, viaEnv.migration.required], [1, false]);

    await mkdir(join(brokenDevshellHome, "control"), { recursive: true });
    await writeFile(join(brokenDevshellHome, "control/config.toml"), "invalid = [[[\n");
    await writeJson(join(isolatedHome, ".devshell/control/extensions/registry.json"), extReg);
    const viaExplicit = await preflightControlUpdate({
        environment: {
            ...process.env,
            PORTABLE_DEVSHELL_HOME: brokenDevshellHome,
            XDG_DATA_HOME: xdgDataHome,
        },
        homeDirectory: isolatedHome,
    });
    assert.deepEqual(
        [viaExplicit.extensions.checkedGenerations, viaExplicit.migration.required],
        [1, false],
    );
});

test("purging an extension removes /config/extensions/<id> from SQLite even when not opened in memory", async (t) => {
    const root = await createTestTempDirectory("purge-ext-sqlite-config");
    const dbPath = join(root, "control.sqlite3");
    t.after(() => rm(root, { force: true, recursive: true }));

    const writer = new ObjectRegistry(dbPath);
    openRegistryState(writer, "/config/extensions/demo", "config.extension", { flag: true });
    writer.dispose();

    const reader = new ObjectRegistry(dbPath);
    t.after(() => reader.dispose());
    const configPath = "/config/extensions/demo";
    assert.deepEqual(
        [reader.getState(configPath), reader.hasStored(configPath)],
        [undefined, true],
    );
    if (!reader.removeControlObject(configPath) && reader.hasStored(configPath)) {
        reader.ensureState(configPath, "config.extension", null, "sqlite");
        reader.removeControlObject(configPath);
    }
    assert.equal(reader.hasStored(configPath), false);

    const verify = new ObjectRegistry(dbPath);
    t.after(() => verify.dispose());
    assert.equal(verify.hasStored(configPath), false);
});
