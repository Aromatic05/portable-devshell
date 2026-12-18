import assert from "node:assert/strict";
import test from "node:test";

import {
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
} from "@portable-devshell/shared";

import { ControlInstances } from "../../../../src/instance/index.ts";
import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { createTestInstance } from "../../../support/InstanceRuntime.ts";

test("ControlInstances loads only enabled instance generations without starting workers", async (t) => {
    const config = createDefaultControlConfig();
    config.instances = [
        normalizeConfigInstanceDraft({
            enabled: true,
            name: "demo-local",
            provider: "local",
        }),
        normalizeConfigInstanceDraft({
            enabled: false,
            name: "demo-disabled",
            provider: "local",
        }),
    ];
    const instances = new ControlInstances();
    t.after(async () => await instances.close());

    await instances.load(config);

    assert.equal(instances.registry.list().length, 1);
    assert.equal(instances.registry.get("demo-disabled"), undefined);
    const active = instances.registry.get("demo-local");
    assert.ok(active);
    assert.equal(active.supervision.snapshot().ready, false);
});

test("Worker metadata changes invalidate Instance lists without a new wire event kind", async (t) => {
    const config = createDefaultControlConfig();
    config.instances = [
        normalizeConfigInstanceDraft({
            enabled: true,
            name: "metadata-local",
            provider: "local",
        }),
    ];
    const objectRegistry = new ObjectRegistry();
    t.after(() => objectRegistry.dispose());
    const instances = new ControlInstances();
    t.after(async () => await instances.close());
    await instances.load(config);
    instances.attachRuntime({ editor: {} as never, objectRegistry, toolCallEndpoint: {} as never });
    const instance = instances.registry.get("metadata-local")!;
    const changes: string[] = [];
    objectRegistry.onChange((change) => {
        if (change.kind === "instance" && typeof change.detail === "string")
            changes.push(change.detail);
    });
    instance.supervision.state.metadataChanged();
    assert.deepEqual(changes, ["registry"]);
    await instances.registry.remove("metadata-local", instance);
    instance.supervision.state.metadataChanged();
    assert.deepEqual(
        changes,
        ["registry"],
        "retired generation must not invalidate a replacement's view",
    );
});

test("ControlInstances closes only owned workers and preserves failed ownership for retry", async () => {
    const config = createDefaultControlConfig();
    config.instances = [
        normalizeConfigInstanceDraft({ name: "owned-ok", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "owned-fail", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "unowned", provider: "local" }),
    ];
    const instances = new ControlInstances();
    await instances.load(config);
    const ownedOk = instances.registry.get("owned-ok")!;
    const ownedFail = instances.registry.get("owned-fail")!;
    const stopped: string[] = [];
    let failStop = true;

    const patchStop = (name: string, instance: typeof ownedOk) => {
        instance.supervision.lifecycle.stop = async () => {
            stopped.push(name);
            if (name === "owned-fail" && failStop) throw new Error("stop failed");
            return instance.supervision.snapshot();
        };
    };
    patchStop("owned-ok", ownedOk);
    patchStop("owned-fail", ownedFail);
    patchStop("unowned", instances.registry.get("unowned")!);
    ownedOk.supervision.ownership.markOwned();
    ownedFail.supervision.ownership.markOwned();

    await assert.rejects(instances.close(), AggregateError);
    assert.deepEqual(stopped, ["owned-ok", "owned-fail"]);
    assert.equal(ownedOk.supervision.ownership.owned, false);
    assert.equal(ownedFail.supervision.ownership.owned, true);

    stopped.length = 0;
    failStop = false;
    await instances.close();
    assert.deepEqual(stopped, ["owned-fail"]);
    assert.equal(ownedFail.supervision.ownership.owned, false);
});

test("Instance removal publishes the committed snapshot before waiting for leases", async () => {
    const instance = createTestInstance(
        normalizeConfigInstanceDraft({
            name: "demo-registry",
            provider: "local",
        }),
    );
    const registry = new InstanceRegistry([instance]);
    const objectRegistry = new ObjectRegistry();
    const snapshots: Array<{ revision: number; names: string[] }> = [];
    objectRegistry.onChange(({ kind, revision }) => {
        if (kind === "instance") {
            snapshots.push({
                names: registry.list().map((entry) => entry.config.name),
                revision,
            });
        }
    });

    const lease = instance.lifecycle.acquireLease();
    const retiring = registry.remove("demo-registry", instance, () => {
        objectRegistry.notify("instance", "registry");
    });

    assert.equal(registry.get("demo-registry"), undefined);
    assert.equal(objectRegistry.revision, 1);
    assert.deepEqual(snapshots, [{ revision: 1, names: [] }]);
    let completed = false;
    void retiring.then(() => {
        completed = true;
    });
    await Promise.resolve();
    assert.equal(completed, false, "retirement must still drain the held lease");

    lease.release();
    assert.equal(await retiring, instance);
    assert.equal(completed, true);
    assert.equal(objectRegistry.revision, 1, "cleanup does not republish a committed removal");
    assert.equal(
        await registry.remove("demo-registry", instance, () =>
            objectRegistry.notify("instance", "registry"),
        ),
        undefined,
    );
    assert.equal(objectRegistry.revision, 1);
    objectRegistry.dispose();
});

test("InstanceRegistry indexes by stable id, rejects duplicate ids, and cleans id index on detach", async () => {
    const uuidA = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const first = createTestInstance(
        normalizeConfigInstanceDraft({
            id: uuidA,
            name: "alpha-one",
            provider: "local",
        }),
    );
    const duplicate = createTestInstance(
        normalizeConfigInstanceDraft({
            id: uuidA,
            name: "alpha-two",
            provider: "local",
        }),
    );

    assert.throws(() => new InstanceRegistry([first, duplicate]), /Duplicate instance id/u);

    const registry = new InstanceRegistry([first]);
    assert.equal(registry.getById(uuidA), first);
    assert.equal(registry.getById(uuidA.toUpperCase()), first);
    assert.throws(() => registry.add(duplicate), /already owned by active instance alpha-one/u);

    await registry.remove("alpha-one", first);
    assert.equal(registry.getById(uuidA), undefined);
    registry.add(duplicate);
    assert.equal(registry.getById(uuidA), duplicate);

    // Instance.update rejects mutating immutable id, and detach clears the registered id.
    assert.throws(
        () =>
            duplicate.update(
                normalizeConfigInstanceDraft({
                    id: "99999999-9999-4999-8999-999999999999",
                    name: "alpha-two",
                    provider: "local",
                }),
            ),
        /Cannot change immutable instance id/u,
    );
    await registry.remove("alpha-two", duplicate);
    assert.equal(registry.getById(uuidA), undefined);
});
