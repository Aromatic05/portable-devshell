import assert from "node:assert/strict";
import test from "node:test";
import type { Instance } from "@portable-devshell/core";
import { asInstanceName, type InstanceListEntry } from "@portable-devshell/shared";

import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import { createInstanceConfigControlObject } from "../../../../src/instance/Route.ts";
import {
    ObjectRegistry,
    createObjectCore,
    createObjectRouteModule,
    registerControlObjects,
} from "../../../../src/object/Public.ts";

test("config instance route exposes list and revisioned snapshot", async (t) => {
    const objectRegistry = new ObjectRegistry();
    t.after(() => objectRegistry.dispose());
    objectRegistry.notify("instance", "config");
    const spec = createInstanceConfigControlObject({
        configuredInstances: () => [],
        objectRegistry,
        registry: new InstanceRegistry([]),
    });
    const handle = {
        definitionId: spec.definition.id,
        objectId: spec.objectId,
        path: "/instances",
    };
    const ctx = { signal: new AbortController().signal };

    assert.deepEqual(await spec.handler(handle, "listInstances", null, ctx), []);
    assert.deepEqual(await spec.handler(handle, "snapshotInstances", null, ctx), {
        instances: [],
        revision: 1,
    });
});

test("config instance route reports the live Worker state and home", async (t) => {
    const objectRegistry = new ObjectRegistry();
    t.after(() => objectRegistry.dispose());
    const snapshot = {
        connectionState: "connected" as const,
        daemonState: "running" as const,
        lastSeq: 12,
        name: asInstanceName("reverse-demo"),
        ready: true,
        status: "ready" as const,
    };
    const runtime = {
        config: { mcpEnabled: true, name: "reverse-demo" },
        supervision: {
            handshake: { homeDirectory: "/home/worker" },
            snapshot: () => snapshot,
        },
    } as unknown as Instance;
    const spec = createInstanceConfigControlObject({
        objectRegistry,
        registry: new InstanceRegistry([runtime]),
    });
    const entries = (await spec.handler(
        { definitionId: spec.definition.id, objectId: spec.objectId, path: "/instances" },
        "listInstances",
        null,
        { signal: new AbortController().signal },
    )) as unknown as InstanceListEntry[];
    assert.equal(entries[0]?.snapshot.status, "ready");
    assert.equal(entries[0]?.snapshot.connectionState, "connected");
    assert.equal(entries[0]?.homeDirectory, "/home/worker");
});

test("orphan cleanup retry gives manual-action-required without touching remote resources", async (t) => {
    const objectRegistry = new ObjectRegistry();
    t.after(() => objectRegistry.dispose());
    let retired = 0;
    const debts = [
        {
            instance: "old-remote",
            provider: "ssh",
            target: "SSH target (inspect the saved instance ssh.command locally)",
            state: "orphaned",
            generationId: "old-generation",
        },
    ];
    const spec = createInstanceConfigControlObject({
        objectRegistry,
        registry: new InstanceRegistry([]),
        editor: {
            async listCleanupDebts() {
                return debts;
            },
            async reconcileCleanupDebt() {
                retired++;
            },
        } as never,
    });
    const handle = {
        definitionId: spec.definition.id,
        objectId: spec.objectId,
        path: "/instances",
    };
    assert.deepEqual(
        await spec.handler(handle, "listCleanupDebts", null, {
            signal: new AbortController().signal,
        }),
        debts,
    );
    await assert.rejects(
        async () =>
            await spec.handler(
                handle,
                "retryCleanupDebt",
                { instanceName: "old-remote" },
                {
                    portContext: { subject: { id: "local", kind: "local-owner" } } as never,
                    signal: new AbortController().signal,
                },
            ),
        (error: unknown) => {
            const failure = error as { code?: string; retryable?: boolean; message?: string };
            assert.equal(failure.code, "instance.cleanupManualRequired");
            assert.equal(failure.retryable, false);
            assert.match(failure.message ?? "", /manual inspection/u);
            return true;
        },
    );
    assert.equal(retired, 0, "orphan remote resources must never be retired by instance name");
});

test("instance admin routes enforce Owner parity across channels and reject non-owners", async (t) => {
    const calls: string[] = [];
    const core = createObjectCore();
    t.after(() => core.dispose());
    const spec = createInstanceConfigControlObject({
        objectRegistry: core.registry,
        create: {
            createInstance: async () => {
                calls.push("create");
                return { name: "new-box" };
            },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        editor: {
            deleteInstance: async () => {
                calls.push("delete");
                return {};
            },
            disableInstance: async () => ({}),
            enableInstance: async () => ({}),
            updateInstanceConfig: async () => ({}),
        } as never,
        registry: new InstanceRegistry([]),
    });
    const registered = registerControlObjects(core, [spec]);
    t.after(registered.dispose);
    const objectPort = createObjectRouteModule({ objectCore: core });
    const invokeOp = objectPort.operations.find(({ name }) => name === "invoke")!;

    for (const kind of ["local-owner", "web-session", "bearer", "oauth2", "pair-code"]) {
        await invokeOp.handle(
            {
                id: `c-${kind}`,
                name: "invoke",
                payload: { input: {}, method: "createInstance", path: "/instances" },
            },
            { subject: { id: `sub-${kind}`, kind } } as never,
        );
        await invokeOp.handle(
            {
                id: `d-${kind}`,
                name: "invoke",
                payload: { input: {}, method: "deleteInstance", path: "/instances" },
            },
            { subject: { id: `sub-${kind}`, kind } } as never,
        );
    }
    assert.equal(calls.length, 10);

    for (const subject of [
        undefined,
        { id: "x", kind: "remote-client" },
        { id: "m", kind: "mcp-client" },
    ]) {
        await assert.rejects(
            async () =>
                await invokeOp.handle(
                    {
                        id: "deny",
                        name: "invoke",
                        payload: { input: {}, method: "createInstance", path: "/instances" },
                    },
                    { subject } as never,
                ),
            (error: unknown) =>
                typeof error === "object" &&
                error !== null &&
                (error as { code?: unknown }).code === "control.ownerAccessDenied",
        );
    }
});
