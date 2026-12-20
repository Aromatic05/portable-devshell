import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
    createProcessTransport,
    Endpoint,
    normalizeConfigInstanceDraft,
    Rpc,
    Stream,
} from "@portable-devshell/shared";

import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import { createInstanceConfigControlObject } from "../../../../src/instance/Route.ts";
import { createObjectCore, registerControlObjects } from "../../../../src/object/Public.ts";
import { OWNER, UUID_A } from "../../object/ObjectTestHarness.ts";

const path = "/instances/alpha";

function setup(t: TestContext) {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const endpoint = new Endpoint({ host: "alpha" });
    t.after(() => endpoint.close());
    const instance = { enabled: true, id: UUID_A, name: "alpha", provider: "local" } as const;
    core.registry.upsertInstance({ ...instance, remoteAcl: [] });
    const spec = createInstanceConfigControlObject({
        configuredInstances: () => [normalizeConfigInstanceDraft(instance)],
        objectRegistry: core.registry,
        process: (name) => createProcessTransport(endpoint, name),
        registry: new InstanceRegistry([]),
    });
    t.after(registerControlObjects(core, [spec]).dispose);
    return { ...core, port: endpoint.bind("process") };
}

test("instance bundle keeps get and routes owner lifecycle calls to the named process", async (t) => {
    const { dispatcher, port } = setup(t);
    const ready = {
        connectionState: "connected",
        daemonState: "running",
        lastSeq: 1,
        name: "alpha",
        ready: true,
        status: "ready",
    };
    const refreshed = { ...ready, lastSeq: 2 };
    const stopped = {
        ...ready,
        connectionState: "disconnected",
        daemonState: "stopped",
        ready: false,
        status: "stopped",
    };
    const starts = new Stream(port);
    starts.onOpen(async (stream, method) => {
        assert.equal(method, "start");
        await stream.close(ready);
    });
    const rpc = new Rpc(port, {
        refresh: () => ({ lastSeq: 2, snapshot: refreshed }),
        stop: () => stopped,
    });
    t.after(() => starts.close());
    t.after(() => rpc.close());

    const methods = dispatcher.describeObject(OWNER, path)!.methods;
    assert.deepEqual(methods.map((m) => m.name).sort(), ["get", "refresh", "start", "stop"]);
    assert.ok(methods.every((m) => m.visibility === "owner"));
    assert.partialDeepStrictEqual(await dispatcher.invoke(OWNER, path, "get", {}), {
        id: UUID_A,
        name: "alpha",
    });
    assert.deepEqual(await dispatcher.invoke(OWNER, path, "start", {}), ready);
    assert.deepEqual(await dispatcher.invoke(OWNER, path, "refresh", {}), refreshed);
    assert.deepEqual(await dispatcher.invoke(OWNER, path, "stop", {}), stopped);
});

test("instance logs read returns process records for the mounted instance and query", async (t) => {
    const { dispatcher, registry, port } = setup(t);
    const logsPath = `${path}/logs`;
    registry.upsertCapability({
        capabilityId: "logs",
        definitionId: "instance.logs",
        instanceId: UUID_A,
    });
    const query = { fromSeq: 7, limit: 1, maxDecodedBytes: 512 };
    const logs = [
        {
            at: "2026-05-01T00:00:00Z",
            instanceName: "alpha",
            message: "worker ready",
            seq: 7,
            stream: "stdout",
        },
    ];
    const rpc = new Rpc(port, {
        readLogs: (payload) => {
            assert.deepEqual(payload, query);
            return logs;
        },
    });
    t.after(() => rpc.close());

    assert.deepEqual(dispatcher.describeObject(OWNER, logsPath)?.methods, [
        { name: "read", visibility: "owner" },
    ]);
    assert.deepEqual(await dispatcher.invoke(OWNER, logsPath, "read", query), logs);
});
