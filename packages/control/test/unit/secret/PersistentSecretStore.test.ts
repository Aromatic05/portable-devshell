import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseExtensionManifest } from "@portable-devshell/extension";

import { ExtensionSecretCapabilityControl } from "../../../src/extension/api/cap/secret/index.ts";
import { ToolCallSecretRewrite } from "../../../src/extension/api/interface/secret/index.ts";
import {
    ContextSecretStore,
    dispatchSecretStoreRequest,
    PersistentSecretStore,
    SecretService,
} from "../../../src/secret/Public.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

test("PersistentSecretStore encrypts on disk, reloads across restarts, enforces scopes/TTL, and clears scope on purge", async () => {
    const dir = await createTestTempDirectory("persistent-secret-vault");
    let now = 10_000;
    const store = new PersistentSecretStore({
        directory: join(dir, "secrets"),
        now: () => now,
    });

    assert.throws(
        () =>
            store.set({
                bytes: Buffer.from("abc"),
                key: "K",
                scope: "invalid:scope",
                source: "cli",
            }),
        { code: "secret.invalidScope" },
    );

    const brave = store.set({
        bytes: Buffer.from("brave-super-secret-token-123"),
        key: "BRAVE_API_KEY",
        scope: "extension:web",
        source: "stdin",
        visibility: "model-hidden",
    });
    assert.equal(brave.persistence, "persistent");
    assert.equal(brave.visibility, "model-hidden");
    assert.equal(brave.scope, "extension:web");

    store.set({
        bytes: Buffer.from("temp-token-999"),
        key: "TEMP_KEY",
        scope: "extension:web",
        source: "cli",
        ttlSec: 5,
        visibility: "model-blind",
    });
    store.set({
        bytes: Buffer.from("owner-only-password"),
        key: "MASTER_PASS",
        scope: "extension:web",
        source: "cli",
        visibility: "user-only",
    });
    store.set({
        bytes: Buffer.from("other-ext-key"),
        key: "OTHER_KEY",
        scope: "extension:browser",
        source: "cli",
        visibility: "model-hidden",
    });

    // Disk file must never contain plaintext secret values.
    const rawVault = readFileSync(join(dir, "secrets", "vault.json"), "utf8");
    assert.equal(rawVault.includes("brave-super-secret-token-123"), false);
    assert.equal(rawVault.includes("owner-only-password"), false);

    // Reload from disk in a fresh store instance.
    const reloaded = new PersistentSecretStore({
        directory: join(dir, "secrets"),
        now: () => now,
    });
    assert.equal(
        reloaded.get("extension:web", "BRAVE_API_KEY")?.utf8,
        "brave-super-secret-token-123",
    );

    // ExtensionSecretCapabilityControl isolates to extension:<self> and excludes user-only.
    const webCap = new ExtensionSecretCapabilityControl({
        allowed: true,
        extensionId: "web",
        vault: reloaded,
    });
    assert.equal((await webCap.get("BRAVE_API_KEY"))?.utf8, "brave-super-secret-token-123");
    assert.equal(await webCap.get("MASTER_PASS"), undefined);
    assert.equal(await webCap.has("MASTER_PASS"), false);
    assert.equal(await webCap.get("OTHER_KEY"), undefined);
    const listedKeys = (await webCap.list()).map((entry) => entry.key);
    assert.deepEqual(listedKeys, ["BRAVE_API_KEY", "TEMP_KEY"]);

    // Undeclared capability rejects reads.
    const deniedCap = new ExtensionSecretCapabilityControl({
        allowed: false,
        extensionId: "web",
        vault: reloaded,
    });
    await assert.rejects(
        () => deniedCap.get("BRAVE_API_KEY"),
        /did not declare the secrets capability/u,
    );

    // TTL expiration prunes expired persistent secret.
    now += 6_000;
    assert.equal(reloaded.get("extension:web", "TEMP_KEY"), undefined);

    // Scope purge removes only target extension namespace.
    assert.equal(reloaded.deleteScope("extension:web"), 2);
    assert.equal(reloaded.list({ scope: "extension:web" }).length, 0);
    assert.equal(reloaded.get("extension:browser", "OTHER_KEY")?.utf8, "other-ext-key");
});

test("dispatchSecretStoreRequest gates persistent operations to localOwner and lists declared slots", async () => {
    const dir = await createTestTempDirectory("secret-service-persistent");
    const persistent = new PersistentSecretStore({ directory: join(dir, "secrets") });
    const service = new SecretService({
        declaredSlots: () => [
            {
                extensionId: "web",
                slots: [
                    {
                        key: "BRAVE_API_KEY",
                        optional: true,
                        summary: "Brave Search API key",
                        visibility: "model-hidden",
                    },
                ],
            },
        ],
        endpoint: {} as never,
        instances: {} as never,
        persistent,
        store: new ContextSecretStore(),
    });

    await assert.rejects(
        () =>
            dispatchSecretStoreRequest(service, { op: "persistentList" }, undefined, {
                localOwner: false,
            }),
        /requires local owner authority/u,
    );

    const beforeSlots = (await dispatchSecretStoreRequest(service, { op: "slots" }, undefined, {
        localOwner: true,
    })) as { slots: Array<{ configured: boolean; key: string }> };
    assert.equal(beforeSlots.slots.length, 1);
    assert.equal(beforeSlots.slots[0]?.configured, false);

    await dispatchSecretStoreRequest(
        service,
        {
            bytesBase64: Buffer.from("brave-key-value-abc").toString("base64"),
            key: "BRAVE_API_KEY",
            op: "persistentSet",
            scope: "extension:web",
            visibility: "model-hidden",
        },
        undefined,
        { localOwner: true },
    );

    const afterSlots = (await dispatchSecretStoreRequest(
        service,
        { extensionId: "web", op: "slots" },
        undefined,
        { localOwner: true },
    )) as { slots: Array<{ configured: boolean; key: string }> };
    assert.equal(afterSlots.slots[0]?.configured, true);

    // Outbound secret rewrite masks persistent model-hidden values without exposing key names.
    const rewrite = new ToolCallSecretRewrite(undefined, new ContextSecretStore(), persistent);
    const scope = rewrite.scope("secret");
    const ctx = scope.context(
        {
            direction: "outbound",
            value: {
                context: {
                    ctxId: "ctx-1",
                    instance: "demo-local",
                    workspace: "/repo",
                },
                kind: "result",
                payload: {},
                tool: "bash_run",
            },
        } as never,
        new AbortController().signal,
    );
    const maskedMap = (await ctx.requestInterface("secret.environment", {
        format: "v2",
    })) as Record<string, { base64: string; utf8?: string }>;
    assert.equal(Object.hasOwn(maskedMap, "BRAVE_API_KEY"), false);
    assert.equal(maskedMap.REDACTED_0?.utf8, "brave-key-value-abc");
});

test("parseExtensionManifest validates secrets.slots and requires schemaVersion >= 1.3.0", () => {
    const base = {
        activation: "lazy",
        apiVersion: "6.0.0",
        capabilities: ["secrets"],
        entry: "index.js",
        extensions: {},
        hostDependencies: {},
        id: "web",
        name: "Web",
        schemaVersion: "2.0.0",
        secrets: {
            slots: [
                {
                    key: "BRAVE_API_KEY",
                    optional: true,
                    summary: "Brave Search API key",
                    visibility: "model-hidden",
                },
            ],
        },
        version: "0.1.0",
    };

    const parsed = parseExtensionManifest(base);
    assert.equal(parsed.secrets?.slots.length, 1);
    assert.equal(parsed.secrets?.slots[0]?.key, "BRAVE_API_KEY");

    assert.throws(
        () => parseExtensionManifest({ ...base, schemaVersion: "1.2.0" }),
        /Unsupported Extension schemaVersion/u,
    );
});

test("PersistentSecretStore keeps loaded=false on transient read/parse failure and recovers without wiping existing secrets", async () => {
    const dir = await createTestTempDirectory("persistent-secret-recovery");
    const secretsDir = join(dir, "secrets");
    const vaultPath = join(secretsDir, "vault.json");

    const writer = new PersistentSecretStore({ directory: secretsDir });
    writer.set({
        bytes: Buffer.from("existing-secret-value"),
        key: "EXISTING_KEY",
        scope: "extension:web",
        source: "cli",
    });
    const validVaultJson = readFileSync(vaultPath, "utf8");

    // Corrupt vault.json temporarily to simulate a transient read/parse failure.
    writeFileSync(vaultPath, "{truncated-json", "utf8");
    const recovering = new PersistentSecretStore({ directory: secretsDir });
    assert.throws(() => recovering.list());
    // A subsequent write while still unreadable must also fail rather than wiping the vault.
    assert.throws(() =>
        recovering.set({
            bytes: Buffer.from("new-secret-value"),
            key: "NEW_KEY",
            scope: "extension:web",
            source: "cli",
        }),
    );

    // Restore valid vault.json; subsequent read and write must preserve EXISTING_KEY.
    writeFileSync(vaultPath, validVaultJson, "utf8");
    recovering.set({
        bytes: Buffer.from("new-secret-value"),
        key: "NEW_KEY",
        scope: "extension:web",
        source: "cli",
    });
    assert.equal(recovering.get("extension:web", "EXISTING_KEY")?.utf8, "existing-secret-value");
    assert.equal(recovering.get("extension:web", "NEW_KEY")?.utf8, "new-secret-value");

    // Verify both keys survived on disk as well.
    const reopened = new PersistentSecretStore({ directory: secretsDir });
    assert.equal(reopened.get("extension:web", "EXISTING_KEY")?.utf8, "existing-secret-value");
    assert.equal(reopened.get("extension:web", "NEW_KEY")?.utf8, "new-secret-value");
});
