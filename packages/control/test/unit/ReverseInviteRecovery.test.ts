import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { ReverseCredentials } from "../../src/instance/reverse/Credentials.js";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.js";
import { ReverseInviteStore } from "../../src/instance/reverse/invite/Store.js";
import { ObjectRegistry } from "../../src/object/Public.js";

test("the same Invite operation survives a lost allocation result, replay, and a lost commit result", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-recovery-"));
    let objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
    const instances = new Map<
        string,
        { config: { name: string; provider: "reverse" }; allocationId: string }
    >();
    let store = new ReverseInviteStore(objectRegistry);
    let allocations = 0;
    let loseAllocation = true;
    const service = () =>
        new ReverseCredentials({
            credentialStore: new ReverseCredentialStore(objectRegistry),
            objectRegistry,
            instanceRegistry: { get: (name) => instances.get(name) as never },
            lookupInviteInstance: async (name) => {
                const current = instances.get(name);
                return current === undefined
                    ? undefined
                    : {
                          provider: current.config.provider,
                          allocationId: current.allocationId,
                      };
            },
            createReverseInstance: async (name, allocationId) => {
                allocations++;
                instances.set(name, {
                    config: { name, provider: "reverse" },
                    allocationId,
                });
                if (loseAllocation) {
                    loseAllocation = false;
                    throw new Error("allocation result lost after persistence");
                }
            },
            deleteReverseInstance: async (name, allocationId) => {
                assert.equal(instances.get(name)?.allocationId, allocationId);
                instances.delete(name);
            },
            publicBaseUrl: "https://ctrl.example.test",
        });
    try {
        const { inviteCode, invite } = await service().createInvite({
            maxUses: 1,
        });
        const input = {
            inviteCode,
            attemptId: randomBytes(32).toString("hex"),
            hostname: "device",
            twoPhase: true,
        };
        await assert.rejects(
            () => service().enrollWithInvite(input),
            /allocation result lost/u,
        );
        assert.equal(allocations, 1);
        assert.equal((await store.listInvites())[0]?.usedCount, 0);
        const restarted = service();
        const [first, duplicate] = await Promise.all([
            restarted.enrollWithInvite(input),
            restarted.enrollWithInvite(input),
        ]);
        assert.deepEqual(first, duplicate);
        assert.equal(allocations, 1);
        assert.equal(instances.size, 1);
        assert.ok(first.commitToken);
        await restarted.commitInviteEnrollment(first.commitToken);
        objectRegistry.dispose();
        objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
        store = new ReverseInviteStore(objectRegistry);
        const afterRestart = service();
        const confirmed = await afterRestart.abortInviteEnrollment(
            first.commitToken,
        );
        assert.equal(confirmed.committed, true);
        assert.equal(confirmed.aborted, false);
        assert.deepEqual(await afterRestart.enrollWithInvite(input), first);
        assert.equal((await store.listInvites())[0]?.usedCount, 1);
        assert.equal(instances.size, 1);
        assert.equal(allocations, 1);
        await afterRestart.revokeInvite(invite.inviteId);
        assert.deepEqual(await service().enrollWithInvite(input), first);
        await assert.rejects(
            () =>
                service().enrollWithInvite({
                    ...input,
                    attemptId: randomBytes(32).toString("hex"),
                }),
            /revoked/u,
        );
    } finally {
        objectRegistry.dispose();
        await rm(home, { recursive: true, force: true });
    }
});

test("cancelled reservations free capacity, retry cleanup, and cannot delete a replacement instance", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-cleanup-"));
    const objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
    const instances = new Map<
        string,
        { config: { name: string; provider: "reverse" }; allocationId: string }
    >();
    const credentials = new ReverseCredentialStore(objectRegistry);
    let failCleanup = true;
    const service = () =>
        new ReverseCredentials({
            credentialStore: new ReverseCredentialStore(objectRegistry),
            objectRegistry,
            instanceRegistry: { get: (name) => instances.get(name) as never },
            lookupInviteInstance: async (name) => {
                const current = instances.get(name);
                return current === undefined
                    ? undefined
                    : {
                          provider: current.config.provider,
                          allocationId: current.allocationId,
                      };
            },
            createReverseInstance: async (name, allocationId) => {
                instances.set(name, {
                    config: { name, provider: "reverse" },
                    allocationId,
                });
            },
            deleteReverseInstance: async (name, allocationId) => {
                if (failCleanup) throw new Error("temporary cleanup failure");
                assert.equal(instances.get(name)?.allocationId, allocationId);
                instances.delete(name);
            },
            publicBaseUrl: "https://ctrl.example.test",
        });
    try {
        const { inviteCode } = await service().createInvite({ maxUses: 1 });
        const input = {
            inviteCode,
            attemptId: randomBytes(32).toString("hex"),
            hostname: "device",
            twoPhase: true,
        };
        const first = await service().enrollWithInvite(input);
        assert.ok(first.commitToken);
        assert.equal(
            (await service().abortInviteEnrollment(first.commitToken)).aborted,
            true,
        );
        assert.equal(
            await credentials.authenticate(first.instance, first.deviceToken),
            false,
        );
        assert.equal(instances.size, 1);
        failCleanup = false;
        assert.equal((await service().listInvites()).invites[0]?.usedCount, 0);
        assert.equal(instances.size, 0);
        await assert.rejects(
            () => service().enrollWithInvite(input),
            /cancelled or expired/u,
        );
        const second = await service().enrollWithInvite({
            ...input,
            attemptId: randomBytes(32).toString("hex"),
        });
        assert.ok(second.commitToken);
        assert.equal(second.instance, first.instance);
        assert.notEqual(second.deviceToken, first.deviceToken);
        assert.equal(
            (await service().abortInviteEnrollment(first.commitToken)).aborted,
            true,
        );
        assert.equal(
            await credentials.authenticate(second.instance, second.deviceToken),
            true,
        );
        assert.equal(instances.size, 1);
        await service().commitInviteEnrollment(second.commitToken);
        assert.equal((await service().listInvites()).invites[0]?.usedCount, 1);
    } finally {
        objectRegistry.dispose();
        await rm(home, { recursive: true, force: true });
    }
});

test("an allocation name alone is not a prepared enrollment", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-prepare-"));
    const objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
    try {
        const store = new ReverseInviteStore(objectRegistry);
        const { inviteCode } = await store.createInvite({ maxUses: 1 });
        const reservation = await store.reserveInvite(
            inviteCode,
            randomBytes(32).toString("hex"),
        );
        await store.bindReservationInstance(
            reservation.inviteId,
            reservation.reservationId,
            "device",
        );
        await assert.rejects(
            () => store.commitByToken(reservation.commitToken),
            /invalid|prepared/u,
        );
        await store.bindReservationInstance(
            reservation.inviteId,
            reservation.reservationId,
            "device",
            true,
        );
        await assert.rejects(
            () =>
                store.commitByToken(reservation.commitToken, async () => false),
            /no longer owns/u,
        );
        assert.equal((await store.listInvites())[0]?.usedCount, 0);
    } finally {
        objectRegistry.dispose();
        await rm(home, { recursive: true, force: true });
    }
});

test("an expired Invite cannot commit a prepared enrollment or consume another use", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-invite-expiry-"));
    const objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
    t.mock.timers.enable({ apis: ["Date"] });
    try {
        const store = new ReverseInviteStore(objectRegistry);
        const { inviteCode } = await store.createInvite({
            maxUses: 1,
            ttlSeconds: 60,
        });
        const reservation = await store.reserveInvite(
            inviteCode,
            randomBytes(32).toString("hex"),
        );
        await store.bindReservationInstance(
            reservation.inviteId,
            reservation.reservationId,
            "device",
            true,
        );
        t.mock.timers.tick(61_000);
        await assert.rejects(
            () =>
                store.commitByToken(reservation.commitToken, async () => true),
            /expired/u,
        );
        const expired = await store.reapExpiredReservations();
        assert.equal(
            expired.some(
                (entry) => entry.reservationId === reservation.reservationId,
            ),
            true,
        );
        assert.equal((await store.listInvites())[0]?.usedCount, 0);
        assert.equal(
            (await store.abortByToken(reservation.commitToken)).aborted,
            true,
        );
        await assert.rejects(
            () =>
                store.reserveInvite(
                    inviteCode,
                    randomBytes(32).toString("hex"),
                ),
            /expired/u,
        );
    } finally {
        t.mock.timers.reset();
        objectRegistry.dispose();
        await rm(home, { recursive: true, force: true });
    }
});
