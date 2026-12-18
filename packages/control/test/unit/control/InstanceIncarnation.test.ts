import assert from "node:assert/strict";
import test from "node:test";
import { createInstance } from "@portable-devshell/core";
import { normalizeConfigInstanceDraft, type InstanceListEnvelope } from "@portable-devshell/shared";

import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { createInstanceConfigControlObject } from "../../../src/instance/Route.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

test("catalog publishes native Instance creation identity across updates and same-name recreation", async () => {
    const home = await createTestTempDirectory("instance-incarnation");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const instances: ReturnType<typeof createInstance>[] = [];
    try {
        const originalId = "33333333-4444-4555-8666-777777777777";
        const replacementId = "88888888-9999-4aaa-8bbb-cccccccccccc";
        const config = normalizeConfigInstanceDraft({
            id: originalId,
            name: "alpha",
            provider: "local",
            enabled: true,
        });
        const original = createInstance(config);
        instances.push(original);
        const registry = new InstanceRegistry([original]);
        const objectRegistry = new ObjectRegistry();
        const route = createInstanceConfigControlObject({ objectRegistry, registry });
        const snapshot = async () =>
            (await route.handler(
                { definitionId: route.definition.id, objectId: route.objectId, path: "/instances" },
                "snapshotInstances",
                null,
                { signal: new AbortController().signal },
            )) as unknown as InstanceListEnvelope;
        const firstEntry = (await snapshot()).instances[0]!;
        const identity = firstEntry.incarnation;
        assert.equal(firstEntry.id, originalId);
        assert.equal(identity, original.incarnation);
        assert.match(identity!, /^[a-f0-9-]{36}$/);
        original.update({ ...config, env: { CHANGED: "yes" } });
        const workerSnapshot = original.supervision.snapshot();
        Object.assign(original.supervision, {
            snapshot: () => ({ ...workerSnapshot, pid: 222, lastSeq: 0 }),
        });
        assert.equal((await snapshot()).instances[0]!.id, originalId);
        assert.equal(
            (await snapshot()).instances[0]!.incarnation,
            identity,
            "the descriptor identity is independent of mutable config and Worker snapshots",
        );
        await registry.remove("alpha", original);
        await original.close();
        const replacement = createInstance(
            normalizeConfigInstanceDraft({
                id: replacementId,
                name: "alpha",
                provider: "local",
                enabled: true,
            }),
        );
        instances.push(replacement);
        registry.add(replacement);
        objectRegistry.notify("instance", "registry");
        const finalEntry = (await snapshot()).instances[0]!;
        objectRegistry.dispose();
        assert.equal(finalEntry.id, replacementId);
        assert.notEqual(finalEntry.id, originalId);
        assert.notEqual(
            finalEntry.incarnation,
            identity,
            "the final same-name catalog retains the creation boundary even without an intervening read",
        );
    } finally {
        await Promise.all(instances.map(async (instance) => await instance.close()));
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
    }
});
