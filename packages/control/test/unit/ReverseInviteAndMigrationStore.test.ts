import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ControlPathHome, createConnectionTransport, Endpoint, type JsonValue, Rpc } from "@portable-devshell/shared";

import { createConnectionRouteModule } from "../../src/instance/reverse/Route.js";
import { ReverseCredentials } from "../../src/instance/reverse/Credentials.js";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.js";
import { ReverseInviteStore } from "../../src/instance/reverse/invite/Store.js";
import { ReverseMigrationStore } from "../../src/instance/reverse/migration/Store.js";

test("multi-device invite enrolls distinct instances with independent tokens and respects limits/revocation", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-test-"));
    try {
        const instances = new Map<string, { config: { name: string; provider: "reverse" }; allocationId: string }>();
        const credentials = new ReverseCredentials({
            createReverseInstance: async (name, allocationId) => {
                instances.set(name, { config: { name, provider: "reverse" }, allocationId });
            },
            lookupInviteInstance: async (name) => {
                const instance = instances.get(name);
                return instance === undefined ? undefined : { provider: instance.config.provider, allocationId: instance.allocationId };
            },
            credentialStore: new ReverseCredentialStore(home),
            homeDirectory: home,
            instanceRegistry: {
                get: (name) => instances.get(name) as never,
            },
            inviteLandingUrl: () => "https://web.example.test/admin/web/",
            publicBaseUrl: "https://ctrl.example.test",
        });

        // Default TTL is 1 day (86400s) and default maxUses is 1.
        const single = await credentials.createInvite({ label: "default-1d" });
        const ttlMs = Date.parse(single.invite.expiresAt) - Date.parse(single.invite.createdAt);
        assert.ok(ttlMs >= 86_395_000 && ttlMs <= 86_405_000);
        assert.equal(single.invite.maxUses, 1);
        assert.equal(single.shareUrl, `https://web.example.test/admin/web/#connect?${new URLSearchParams({ invite: single.inviteCode, controller: "https://ctrl.example.test" })}`);
        assert.ok(single.commands.linux.includes("DEVSHELL_INVITE_CODE="));

        // Multi-use invite (maxUses: 2) generates unique instances and distinct tokens.
        const multi = await credentials.createInvite({ label: "team", maxUses: 2 });
        const first = await credentials.enrollWithInvite({
            hostname: "MacBook-Air.local",
            inviteCode: multi.inviteCode,
        });
        const second = await credentials.enrollWithInvite({
            hostname: "MacBook-Air.local",
            inviteCode: multi.inviteCode,
        });
        assert.equal(first.instance, "macbook-air");
        assert.equal(second.instance, "macbook-air-2");
        assert.notEqual(first.deviceToken, second.deviceToken);

        // Third use exceeds maxUses.
        await assert.rejects(
            () =>
                credentials.enrollWithInvite({
                    hostname: "MacBook-Air.local",
                    inviteCode: multi.inviteCode,
                }),
            /usage limit/iu,
        );

        // Explicit duplicate instance name is rejected without consuming invite.
        await assert.rejects(
            () =>
                credentials.enrollWithInvite({
                    instance: "macbook-air",
                    inviteCode: single.inviteCode,
                }),
            /already exists/iu,
        );

        // Revoking an invite prevents subsequent enrollment.
        await credentials.revokeInvite(single.invite.inviteId);
        await assert.rejects(
            () =>
                credentials.enrollWithInvite({
                    hostname: "linux-box",
                    inviteCode: single.inviteCode,
                }),
            /revoked/iu,
        );
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("ReverseMigrationStore persists directive and records per-instance completion/failure", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-migration-test-"));
    try {
        const store = new ReverseMigrationStore(home);
        assert.equal(await store.getDirective(), null);

        const started = await store.startMigration({
            controllerUrl: "https://new-ctrl.example.test/",
            spkiSha256: "abc123",
        });
        assert.equal(started.controllerUrl, "https://new-ctrl.example.test");
        assert.equal(started.spkiSha256, "abc123");

        await store.recordInstanceOutcome(started.migrationId, "reverse-mac", true);
        await store.recordInstanceOutcome(started.migrationId, "reverse-win", false, "TLS timeout");

        // Reload from disk with a new store instance.
        const reloaded = await new ReverseMigrationStore(home).getDirective();
        assert.ok(reloaded !== null);
        assert.deepEqual(reloaded.completedInstances, ["reverse-mac"]);
        assert.equal(reloaded.failedInstances["reverse-win"], "TLS timeout");

        const cancelled = await store.cancelMigration(started.migrationId);
        assert.equal(cancelled.cancelled, true);
        assert.equal(await store.getDirective(), null);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("ReverseInviteStore validates TTL and maxUses bounds", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-bounds-"));
    try {
        const store = new ReverseInviteStore(home);
        await assert.rejects(() => store.createInvite({ ttlSeconds: 10 }), /ttlSeconds/iu);
        await assert.rejects(() => store.createInvite({ ttlSeconds: 8 * 86400 }), /ttlSeconds/iu);
        await assert.rejects(() => store.createInvite({ maxUses: 0 }), /maxUses/iu);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("concurrent single-use invite enrollment allows only one winner and leaves zero orphans", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-race-"));
    try {
        const instances = new Map<string, { config: { name: string; provider: "reverse" }; allocationId: string }>();
        const deleted: string[] = [];
        const credentials = new ReverseCredentials({
            createReverseInstance: async (name, allocationId) => {
                await new Promise((resolve) => setTimeout(resolve, 25));
                instances.set(name, { config: { name, provider: "reverse" }, allocationId });
            },
            lookupInviteInstance: async (name) => {
                const instance = instances.get(name);
                return instance === undefined ? undefined : { provider: instance.config.provider, allocationId: instance.allocationId };
            },
            credentialStore: new ReverseCredentialStore(home),
            deleteReverseInstance: async (name) => {
                deleted.push(name);
                instances.delete(name);
            },
            homeDirectory: home,
            instanceRegistry: {
                get: (name) => instances.get(name) as never,
            },
            publicBaseUrl: "https://ctrl.example.test",
        });

        const single = await credentials.createInvite({ label: "race", maxUses: 1 });
        const results = await Promise.allSettled([
            credentials.enrollWithInvite({ hostname: "host-a", inviteCode: single.inviteCode }),
            credentials.enrollWithInvite({ hostname: "host-b", inviteCode: single.inviteCode }),
        ]);
        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(instances.size, 1);
        assert.equal(deleted.length, 0);

        // If revocation happens mid-enrollment, compensation deletes the newly created instance.
        const second = await credentials.createInvite({ label: "revoke-mid", maxUses: 1 });
        const midCredentials = new ReverseCredentials({
            createReverseInstance: async (name, allocationId) => {
                instances.set(name, { config: { name, provider: "reverse" }, allocationId });
                await new ReverseInviteStore(home).revokeInvite(second.invite.inviteId);
            },
            lookupInviteInstance: async (name) => {
                const instance = instances.get(name);
                return instance === undefined ? undefined : { provider: instance.config.provider, allocationId: instance.allocationId };
            },
            credentialStore: new ReverseCredentialStore(home),
            deleteReverseInstance: async (name) => {
                deleted.push(name);
                instances.delete(name);
            },
            homeDirectory: home,
            instanceRegistry: {
                get: (name) => instances.get(name) as never,
            },
            publicBaseUrl: "https://ctrl.example.test",
        });
        await assert.rejects(
            () =>
                midCredentials.enrollWithInvite({
                    hostname: "host-c",
                    inviteCode: second.inviteCode,
                }),
            /revoked/iu,
        );
        assert.equal(instances.has("host-c"), false);
        assert.deepEqual(deleted, ["host-c"]);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("concurrent same-hostname invite enrollment auto-disambiguates and two-phase abort restores invite", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-samehost-"));
    try {
        const instances = new Map<string, { config: { name: string; provider: "reverse" }; allocationId: string }>();
        const credentials = new ReverseCredentials({
            createReverseInstance: async (name, allocationId) => {
                await new Promise((resolve) => setTimeout(resolve, 15));
                if (instances.has(name)) {
                    throw new Error(`duplicate instance ${name}`);
                }
                instances.set(name, { config: { name, provider: "reverse" }, allocationId });
            },
            lookupInviteInstance: async (name) => {
                const instance = instances.get(name);
                return instance === undefined ? undefined : { provider: instance.config.provider, allocationId: instance.allocationId };
            },
            credentialStore: new ReverseCredentialStore(home),
            deleteReverseInstance: async (name) => {
                instances.delete(name);
            },
            homeDirectory: home,
            instanceRegistry: {
                get: (name) => instances.get(name) as never,
            },
            publicBaseUrl: "https://ctrl.example.test",
        });

        const multi = await credentials.createInvite({ label: "same-host", maxUses: 2 });
        const [a, b] = await Promise.all([
            credentials.enrollWithInvite({ hostname: "MacBook-Air.local", inviteCode: multi.inviteCode }),
            credentials.enrollWithInvite({ hostname: "MacBook-Air.local", inviteCode: multi.inviteCode }),
        ]);
        const names = [a.instance, b.instance].sort();
        assert.deepEqual(names, ["macbook-air", "macbook-air-2"]);
        assert.notEqual(a.deviceToken, b.deviceToken);

        // Two-phase enrollment: aborting before commit releases the single-use invite and deletes the provisional instance.
        const single = await credentials.createInvite({ label: "two-phase", maxUses: 1 });
        const prepared = await credentials.enrollWithInvite({
            hostname: "laptop",
            inviteCode: single.inviteCode,
            twoPhase: true,
        });
        assert.ok(prepared.commitToken !== undefined);
        assert.equal(instances.has("laptop"), true);

        const aborted = await credentials.abortInviteEnrollment(prepared.commitToken);
        assert.equal(aborted.aborted, true);
        assert.equal(instances.has("laptop"), false);

        // The single-use invite can now be redeemed again and committed cleanly.
        const retried = await credentials.enrollWithInvite({
            hostname: "laptop",
            inviteCode: single.inviteCode,
            twoPhase: true,
        });
        assert.ok(retried.commitToken !== undefined);
        const committed = await credentials.commitInviteEnrollment(retried.commitToken);
        assert.equal(committed.committed, true);
        assert.equal(committed.instance, "laptop");

        // Crash recovery & idempotency: a brand-new ReverseCredentials instance
        // after Control restart commits the same token idempotently without
        // double-incrementing usedCount.
        const afterRestart = new ReverseCredentials({
            lookupInviteInstance: async (name) => {
                const instance = instances.get(name);
                return instance === undefined ? undefined : { provider: instance.config.provider, allocationId: instance.allocationId };
            },
            credentialStore: new ReverseCredentialStore(home),
            homeDirectory: home,
            instanceRegistry: {
                get: (name) => instances.get(name) as never,
            },
            publicBaseUrl: "https://ctrl.example.test",
        });
        const idempotent = await afterRestart.commitInviteEnrollment(retried.commitToken);
        assert.equal(idempotent.committed, true);
        assert.equal(idempotent.instance, "laptop");
        const { invites } = await afterRestart.listInvites();
        const storedSingle = invites.find((i) => i.inviteId === single.invite.inviteId);
        assert.equal(storedSingle?.usedCount, 1);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("ReverseMigrationStore server-arbitrated commit rejects cancelled or superseded migrations", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-migration-arbitration-"));
    try {
        const store = new ReverseMigrationStore(home);
        const migA = await store.startMigration({ controllerUrl: "https://ctrl-a.example.test" });
        await store.cancelMigration(migA.migrationId);
        const migB = await store.startMigration({ controllerUrl: "https://ctrl-b.example.test", targetInstances: ["reverse-mac", "reverse-win"] });

        // A was superseded by B -> commit A is rejected.
        assert.equal(await store.commitInstance(migA.migrationId, "reverse-mac"), false);
        // Authorization is not proof that the Worker persisted its new URL.
        assert.equal(await store.commitInstance(migB.migrationId, "not-in-migration"), false);
        await store.recordInstanceOutcome(migB.migrationId, "not-in-migration", true);
        assert.equal(await store.commitInstance(migB.migrationId, "reverse-mac"), true);
        assert.deepEqual((await store.getDirective())?.completedInstances, []);
        await store.recordInstanceOutcome(migB.migrationId, "reverse-mac", false, "configuration write failed");
        assert.equal((await store.getDirective())?.failedInstances["reverse-mac"], "configuration write failed");
        await store.recordInstanceOutcome(migB.migrationId, "reverse-mac", true);
        await store.recordInstanceOutcome(migB.migrationId, "reverse-mac", false, "late failure");
        assert.deepEqual((await store.getDirective())?.completedInstances, ["reverse-mac"]);
        assert.deepEqual((await store.getDirective())?.failedInstances, {});

        // Cancel B -> subsequent commit for another instance on B is rejected.
        await store.cancelMigration(migB.migrationId);
        assert.equal(await store.commitInstance(migB.migrationId, "reverse-win"), false);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("connection routes serialize starts and only cancel the confirmed migration", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-migration-cas-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const credentials = new ReverseCredentials({
        credentialStore: new ReverseCredentialStore(home),
        homeDirectory: home,
        instanceRegistry: { get: () => undefined },
        publicBaseUrl: "https://ctrl.example.test",
    });
    const broadcasts: string[] = [];
    credentials.setMigrationBroadcaster((message) => broadcasts.push(message.type));
    const { operations } = createConnectionRouteModule(credentials);
    const invoke = async (name: string, payload: JsonValue) => {
        const op = operations.find((operation) => operation.name === name);
        assert.ok(op);
        return await op.handle({ id: "test", name, payload }, {} as never);
    };
    const first = { controllerUrl: "https://first.example.test" };
    const second = { controllerUrl: "https://second.example.test" };
    const starts = await Promise.allSettled([
        invoke("startMigrationIfIdle", first),
        invoke("startMigration", second),
    ]);
    assert.equal(starts.filter(({ status }) => status === "fulfilled").length, 1);
    const rejected = starts.find(({ status }) => status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.equal(rejected.reason.code, "control.reverseMigrationConflict");
    const { migration: a } = await credentials.getMigrationStatus();
    assert.ok(a);
    assert.deepEqual(broadcasts, ["migrate"]);
    const invalidPayloads: JsonValue[] = [{}, { migrationId: " " }, { migrationId: 42 }];
    for (const payload of invalidPayloads) {
        await assert.rejects(invoke("cancelMigration", payload), /requires migrationId/u);
    }
    assert.deepEqual(await invoke("cancelMigrationIfCurrent", { migrationId: a.migrationId }), { cancelled: true });
    assert.deepEqual(await invoke("cancelMigrationIfCurrent", { migrationId: a.migrationId }), { cancelled: false });
    await invoke("startMigrationIfIdle", second);
    const { migration: b } = await credentials.getMigrationStatus();
    assert.ok(b);
    assert.notEqual(b.migrationId, a.migrationId);
    await assert.rejects(invoke("cancelMigrationIfCurrent", { migrationId: a.migrationId }), {
        code: "control.reverseMigrationConflict",
        retryable: false,
    });
    assert.deepEqual((await credentials.getMigrationStatus()).migration, b);
    assert.deepEqual(broadcasts, ["migrate", "migrateCancel", "migrate"]);
    await writeFile(join(new ControlPathHome(home).reverseDir, "migration.json"), "{}");
    await assert.rejects(invoke("startMigrationIfIdle", second), /Invalid reverse migration file/u);
    assert.equal(broadcasts.length, 3);
});

test("migration transport pins IDs across a real RPC boundary and never falls back to legacy writes", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-migration-rpc-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const credentials = new ReverseCredentials({
        credentialStore: new ReverseCredentialStore(home),
        homeDirectory: home,
        instanceRegistry: { get: () => undefined },
        publicBaseUrl: "https://ctrl.example.test",
    });
    const endpoint = new Endpoint({ host: "@control" });
    t.after(() => endpoint.close());
    const rpc = new Rpc(endpoint.bind("connection"));
    t.after(() => rpc.close());
    const guarded: Array<() => void> = [];
    for (const { name, handle } of createConnectionRouteModule(credentials).operations) {
        const remove = rpc.handle(name, (payload) =>
            handle({ name, id: "test", payload: payload as JsonValue }, {} as never),
        );
        if (name === "startMigrationIfIdle" || name === "cancelMigrationIfCurrent") guarded.push(remove);
    }
    const client = createConnectionTransport(endpoint);
    const target = { controllerUrl: "https://new.example.test" };
    const a = await client.startMigration(target);
    assert.deepEqual(await client.cancelMigration(a.migrationId), { cancelled: true });
    const b = await client.startMigration(target);
    await assert.rejects(client.cancelMigration(a.migrationId), { code: "control.reverseMigrationConflict" });
    assert.deepEqual((await client.getMigrationStatus()).migration, b);

    // Simulate an older Control with only the original, unconditional operations.
    for (const remove of guarded) remove();
    await assert.rejects(client.cancelMigration(b.migrationId), { code: "method_not_found" });
    assert.deepEqual((await client.getMigrationStatus()).migration, b);
    await credentials.cancelMigration(b.migrationId);
    await assert.rejects(client.startMigration(target), { code: "method_not_found" });
    assert.deepEqual(await client.getMigrationStatus(), { migration: null });
});
