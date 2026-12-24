import assert from "node:assert/strict";
import test from "node:test";

import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import {
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    type ControlConfig,
} from "@portable-devshell/shared";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import { ConfigBatchEditor } from "../../../../src/config/editor/Batch.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { InstanceEditorCoordinator } from "../../../../src/instance/editor/index.ts";
import { InstanceCreateCoordinator } from "../../../../src/instance/editor/create/index.ts";
import { deferred } from "../../../support/Async.ts";
import { createTestInstance, testRuntimeHooks } from "../../../support/InstanceRuntime.ts";

function configWithInstances(extraNames: readonly string[] = []): ControlConfig {
    const config = createDefaultControlConfig();
    config.mcp.enabled = true;
    config.instances = ["demo-local", ...extraNames].map((name) =>
        normalizeConfigInstanceDraft({
            name,
            provider: "local",
            ...(name === "unrelated-local" ? {} : { security: { mode: "disabled" } }),
        }),
    );
    return config;
}

function setupEditor(
    opts: {
        extraNames?: readonly string[];
        failWrite?: () => boolean;
        firstInstanceOverrides?: Parameters<typeof createTestInstance>[1];
        hooks?: Partial<ReturnType<typeof testRuntimeHooks>>;
        isPreviousLifecycleRecoveryPending?: (name: string) => boolean;
        writeError?: string;
    } = {},
) {
    let config = configWithInstances(opts.extraNames);
    const instances = config.instances.map((inst, idx) =>
        createTestInstance(inst, idx === 0 ? opts.firstInstanceOverrides : undefined),
    );
    const registry = new InstanceRegistry(instances);
    const objectRegistry = new ObjectRegistry();
    const hooks = { ...testRuntimeHooks(), ...opts.hooks };
    const engine = new ConfigEngine({
        configStore: {
            async write(next) {
                if (opts.failWrite?.())
                    throw new Error(opts.writeError ?? "injected write failure");
                config = next;
            },
        },
        getConfig: () => config,
        runtimePreflight: { async assertAvailable() {} },
        setConfig: (next) => {
            config = next;
        },
    });
    const coordinator = new InstanceEditorCoordinator({
        ...hooks,
        engine,
        instanceRegistry: registry,
        isPreviousLifecycleRecoveryPending: opts.isPreviousLifecycleRecoveryPending,
        objectRegistry,
    });
    return {
        coordinator,
        engine,
        get config() {
            return config;
        },
        hooks,
        instances,
        objectRegistry,
        original: instances[0]!,
        registry,
    };
}

async function assertHealthyUpdateUnblocked(
    coordinator: InstanceEditorCoordinator,
    getConfig: () => ControlConfig,
    timeoutMessage: string,
) {
    await Promise.race([
        coordinator.updateInstanceConfig({
            instanceName: "healthy-local",
            patch: { security: { mode: "workspace" } },
        }),
        new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(timeoutMessage)), 2000),
        ),
    ]);
    assert.equal(
        getConfig().instances.find((x) => x.name === "healthy-local")?.security.mode,
        "workspace",
    );
}

for (const tc of [
    {
        action: "delete" as const,
        timeoutMsg: "unrelated config update blocked by drain",
        title: "a draining Instance deletion does not block unrelated config commits",
    },
    {
        action: "disable" as const,
        timeoutMsg: "a draining ToolCall blocked other config commits",
        title: "accepted ToolCall drain during disable does not hold the global config lock",
    },
]) {
    test(tc.title, async () => {
        const s = setupEditor({ extraNames: ["healthy-local"] });
        const lease = s.original.lifecycle.acquireLease();
        const pending =
            tc.action === "delete"
                ? s.coordinator.deleteInstance({ instanceName: "demo-local" })
                : s.coordinator.disableInstance({ instanceName: "demo-local" });
        try {
            await assertHealthyUpdateUnblocked(s.coordinator, () => s.config, tc.timeoutMsg);
        } finally {
            lease.release();
        }
        const result = (await pending) as Record<string, unknown>;
        if (tc.action === "disable") assert.equal(result.cleanupPending, false);
    });
}

test("disable retirement joins concurrent reconciliation without blocking unrelated updates", async () => {
    const s = setupEditor({ extraNames: ["healthy-local"] });
    const entered = deferred(),
        gate = deferred();
    let retirements = 0;
    s.coordinator.registerInstanceDisableRetirement(async (instance) => {
        if (instance.name !== "demo-local") return;
        retirements++;
        entered.resolve();
        await gate.promise;
    });
    const disable = s.coordinator.disableInstance({ instanceName: "demo-local" });
    try {
        await entered.promise;
        const recovery = s.coordinator.reconcileCleanupDebt("demo-local");
        await assertHealthyUpdateUnblocked(
            s.coordinator,
            () => s.config,
            "healthy update blocked by disable cleanup",
        );
        assert.equal(retirements, 1);
        gate.resolve();
        const [result] = await Promise.all([disable, recovery]);
        assert.equal((result as Record<string, unknown>).cleanupPending, false);
        assert.equal(retirements, 1, "in-flight disable must not run a second cleanup");
    } finally {
        gate.resolve();
        await disable;
    }
});

test("batch Instance cleanup runs outside the global configuration lock", async () => {
    const s = setupEditor({ extraNames: ["healthy-local"] });
    const batch = new ConfigBatchEditor(s.engine, s.coordinator);
    const entered = deferred(),
        pending = deferred();
    s.coordinator.registerInstanceDisableRetirement(async (instance) => {
        if (instance.name === "demo-local") {
            entered.resolve();
            await pending.promise;
        }
    });
    const updating = batch.updateConfig({
        instance: { instanceName: "demo-local", patch: { enabled: false } },
    });
    try {
        await entered.promise;
        await assertHealthyUpdateUnblocked(
            s.coordinator,
            () => s.config,
            "batch cleanup held the global config lock",
        );
        pending.resolve();
        assert.equal(((await updating) as Record<string, unknown>).cleanupPending, false);
    } finally {
        pending.resolve();
        await updating;
    }
});

test("failed rebuild descriptor finalization remains recoverable cleanup debt", async (t) => {
    const s = setupEditor({
        firstInstanceOverrides: {
            async close() {
                throw new Error("old generation close failed");
            },
        },
    });
    const warnings: unknown[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(...args));
    const result = (await s.coordinator.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { security: { mode: "workspace" } },
    })) as Record<string, unknown>;
    assert.equal(result.cleanupPending, true);
    assert.match(String(result.cleanupWarnings), /old generation close failed/u);
    assert.notEqual(s.registry.get("demo-local"), s.original);
    await assert.rejects(
        s.coordinator.assertInstanceCleanupSettled("demo-local", false),
        /incomplete lifecycle cleanup/u,
    );
    assert.equal(warnings.length, 1);
});

test("disable reports committed config and incomplete resource cleanup separately", async (t) => {
    const s = setupEditor();
    s.coordinator.registerInstanceDisableRetirement(async () => {
        throw new Error("retirement hook failed");
    });
    t.mock.method(console, "warn", () => undefined);
    const result = (await s.coordinator.disableInstance({
        instanceName: "demo-local",
    })) as Record<string, unknown>;
    assert.equal(s.config.instances[0]?.enabled, false);
    assert.equal(result.cleanupPending, true);
    assert.match(String(result.cleanupWarnings), /retirement hook failed/u);
});

test("concurrent debt recovery joins deletion and never retires newly created same-name resources", async () => {
    const resources = new Map([["demo-local", "old"]]);
    const blocked = deferred(),
        started = deferred();
    let retirements = 0;
    const s = setupEditor({
        hooks: {
            createRuntimeInstance: (instance) => {
                resources.set(instance.name, "new");
                return createTestInstance(instance);
            },
        },
    });
    const creator = new InstanceCreateCoordinator({
        ...s.hooks,
        assertCleanupSettled: (instance, reconcile) =>
            s.coordinator.assertInstanceCleanupSettled(instance, reconcile),
        engine: s.engine,
        instanceRegistry: s.registry,
        objectRegistry: s.objectRegistry,
    });
    s.coordinator.registerInstanceDeleteRetirement(async (instance) => {
        if (++retirements === 1) {
            started.resolve();
            await blocked.promise;
        }
        resources.delete(instance.name);
    });

    const deletion = s.coordinator.deleteInstance({ instanceName: "demo-local" });
    try {
        await started.promise;
        const recovery = s.coordinator.reconcileCleanupDebt("demo-local");
        let recreated = false;
        const creating = creator
            .createInstance({
                name: "demo-local",
                provider: "local",
                security: { mode: "disabled" },
            })
            .then((result) => {
                recreated = true;
                return result;
            });
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(retirements, 1, "a pending cleanup cannot be replayed");
        assert.equal(recreated, false, "old cleanup must fence same-name creation");
        assert.equal(resources.get("demo-local"), "old");
        blocked.resolve();
        const [deleted, , created] = await Promise.all([deletion, recovery, creating]);
        assert.equal((deleted as Record<string, unknown>).cleanupPending, false);
        assert.equal(created.name, "demo-local");
        assert.equal(retirements, 1, "only one retirement may run for the old generation");
        assert.equal(resources.get("demo-local"), "new");
        assert.equal(s.registry.get("demo-local") !== undefined, true);
    } finally {
        blocked.resolve();
        await deletion;
    }
});

test("failed delete persistence releases the instance cleanup reservation", async () => {
    let failPersist = true;
    const s = setupEditor({
        failWrite: () => failPersist,
        writeError: "injected config write failure",
    });
    await assert.rejects(
        s.coordinator.deleteInstance({ instanceName: "demo-local" }),
        /injected config write failure/u,
    );
    await s.coordinator.assertInstanceCleanupSettled("demo-local", false);
    assert.equal(s.registry.get("demo-local"), s.original);
    assert.equal(s.config.instances.length, 1);
    failPersist = false;
    const deleted = (await s.coordinator.deleteInstance({ instanceName: "demo-local" })) as Record<
        string,
        unknown
    >;
    assert.equal(deleted.cleanupPending, false);
    await s.coordinator.assertInstanceCleanupSettled("demo-local", false);
});

test("failed generation retirement leaves committed rebuild debt until reconciliation", async (t) => {
    const generations: ReturnType<typeof createTestInstance>[] = [];
    let retirementCalls = 0;
    const s = setupEditor({
        hooks: {
            createRuntimeInstance: (instance) => {
                const descriptor = createTestInstance(instance);
                generations.push(descriptor);
                return descriptor;
            },
        },
    });
    s.coordinator.registerInstanceGenerationRetirement(async () => {
        if (++retirementCalls === 1) throw new Error("generation retirement failed once");
    });
    const warnings: unknown[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(...args));
    await s.coordinator.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { security: { mode: "workspace" } },
    });

    assert.deepEqual(
        [
            retirementCalls,
            s.config.instances[0]?.security.mode,
            s.original.lifecycle.retired,
            generations.length,
            s.registry.get("demo-local"),
            warnings.length,
        ],
        [1, "workspace", true, 1, undefined, 1],
    );
    await s.coordinator.assertInstanceCleanupSettled("demo-local");
    assert.deepEqual(
        [
            retirementCalls,
            generations.length,
            s.registry.get("demo-local"),
            s.registry.get("demo-local")?.lifecycle.active,
        ],
        [2, 2, generations[1], true],
    );
});

test("disable wait-cancel failure is cleanup debt after admission drains", async () => {
    const workerStops: number[] = [];
    const s = setupEditor({
        firstInstanceOverrides: {
            async stop() {
                workerStops.push(1);
                return { daemonState: "stopped", ready: false, status: "stopped" };
            },
        },
    });
    s.coordinator.registerInstanceDisableRetirement(async () => {
        throw new Error("wait cancellation failed");
    });
    await s.coordinator.disableInstance({ instanceName: "demo-local" });
    assert.deepEqual(
        [s.config.instances[0]?.enabled, s.registry.get("demo-local"), workerStops],
        [false, undefined, [1]],
    );
    await assert.rejects(
        s.coordinator.assertInstanceCleanupSettled("demo-local"),
        /incomplete lifecycle cleanup/u,
    );
});

test("delete cleanup debt retries provider retirement before finalizing the generation", async () => {
    let providerRetirements = 0,
        finalizations = 0;
    const s = setupEditor({
        firstInstanceOverrides: {
            async close() {
                finalizations += 1;
            },
            async retireProviderResources() {
                if (++providerRetirements === 1) throw new Error("provider cleanup failed once");
            },
        },
        hooks: {
            finalizeRuntimeInstance: async () => {
                finalizations += 1;
            },
        },
    });
    const deleted = (await s.coordinator.deleteInstance({ instanceName: "demo-local" })) as Record<
        string,
        unknown
    >;
    assert.equal(deleted.cleanupPending, true);
    assert.match(String(deleted.cleanupWarnings), /provider cleanup failed once/u);
    assert.deepEqual(
        [s.config.instances, s.registry.get("demo-local"), providerRetirements, finalizations],
        [[], undefined, 1, 0],
    );
    const pending = await s.coordinator.listCleanupDebts();
    assert.deepEqual(
        [pending.length, pending[0]?.instance, pending[0]?.state],
        [1, "demo-local", "pending"],
    );
    assert.match(pending[0]?.reason ?? "", /provider cleanup failed once/u);
    assert.ok(pending[0]?.createdAt);
    assert.match(pending[0]?.guidance ?? "", /cleanup retry demo-local/u);
    assert.equal(JSON.stringify(pending).includes("deviceToken"), false);

    await s.coordinator.reconcileCleanupDebt("demo-local");
    await s.coordinator.assertInstanceCleanupSettled("demo-local");
    assert.deepEqual(
        [providerRetirements, finalizations, await s.coordinator.listCleanupDebts()],
        [2, 1, []],
    );
});

test("new editor rejects a former Control generation's in-flight retirement", async () => {
    let oldGenerationBusy = true;
    const s = setupEditor({
        extraNames: ["unrelated-local"],
        isPreviousLifecycleRecoveryPending: (name) => name === "demo-local" && oldGenerationBusy,
    });
    await assert.rejects(
        s.coordinator.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { security: { mode: "workspace" } },
        }),
        /incomplete lifecycle cleanup/u,
    );
    await assert.rejects(
        s.coordinator.reconcileCleanupDebt("demo-local"),
        /incomplete lifecycle cleanup/u,
    );
    await s.coordinator.updateInstanceConfig({
        instanceName: "unrelated-local",
        patch: { security: { mode: "workspace" } },
    });
    assert.equal(s.config.instances[1]?.security.mode, "workspace");
    oldGenerationBusy = false;
    await s.coordinator.assertInstanceCleanupSettled("demo-local", false);
});

test("cleanup-only Worker stops after a failed Context cleanup", async () => {
    const events: string[] = [];
    const instance = createTestInstance(configWithInstances().instances[0]!, {
        async releaseAlerts() {
            events.push("releaseAlerts");
            throw new Error("Context cleanup failed");
        },
        async start() {
            events.push("start");
        },
        async stop() {
            events.push("stop");
        },
    });
    await assert.rejects(
        instance.withWorkerForCleanup((w) => w.releaseAlerts("/workspace")),
        /Context cleanup failed/u,
    );
    assert.deepEqual(events, ["start", "releaseAlerts", "stop"]);
});

test("cleanup reuses an already-ready Worker without stopping it", async () => {
    const events: string[] = [];
    const instance = createTestInstance(configWithInstances().instances[0]!, {
        async releaseReference() {
            events.push("releaseReference");
        },
        async start() {
            events.push("start");
        },
        async stop() {
            events.push("stop");
        },
    });
    await instance.supervision.lifecycle.start();
    events.length = 0;
    await instance.withWorkerForCleanup((w) => w.releaseReference("ctx-test"));
    assert.deepEqual(events, ["releaseReference"]);
});

test("disabling a self-managed Instance does not stop its Worker", async () => {
    const instance = createTestInstance(configWithInstances().instances[0]!, {
        managementMode: "selfManaged",
        async stop() {
            throw new Error("self-managed Worker must not be stopped by Control");
        },
    });
    await instance.stopWorkerForDisable();
});

test("disable debt can be retried before enabling a fresh generation", async () => {
    const s = setupEditor();
    let failedHooks = 0;
    const failure = new Error("subscription retirement unavailable");
    s.coordinator.registerInstanceDisableRetirement(async () => {
        if (++failedHooks === 1) throw failure;
    });
    const disabled = (await s.coordinator.disableInstance({
        instanceName: "demo-local",
    })) as Record<string, unknown>;
    assert.deepEqual(
        [disabled.cleanupPending, s.config.instances[0]!.enabled, s.registry.get("demo-local")],
        [true, false, undefined],
    );
    assert.throws(() => s.original.lifecycle.acquireLease(), /retired/u);
    await assert.rejects(
        s.coordinator.assertInstanceCleanupSettled("demo-local", false),
        /incomplete lifecycle cleanup/u,
    );

    await s.coordinator.reconcileCleanupDebt("demo-local");
    await s.coordinator.assertInstanceCleanupSettled("demo-local", false);
    assert.equal(failedHooks, 2);
    await s.coordinator.enableInstance({ instanceName: "demo-local" });
    const replacement = s.registry.get("demo-local");
    assert.ok(replacement && replacement !== s.original && replacement.lifecycle.active);
    assert.equal(s.config.instances[0]!.enabled, true);
    await s.coordinator.reconcileCleanupDebt("demo-local");
    assert.deepEqual([s.registry.get("demo-local"), failedHooks], [replacement, 2]);
});

test("failed disable persistence preserves admission and revision and permits a later retry", async () => {
    let failWrite = true;
    const s = setupEditor({
        failWrite: () => failWrite,
        writeError: "disk write rejected",
    });
    let retirements = 0;
    s.coordinator.registerInstanceDisableRetirement(async () => {
        retirements += 1;
    });
    await assert.rejects(
        s.coordinator.disableInstance({ instanceName: "demo-local" }),
        /disk write rejected/u,
    );
    assert.deepEqual(
        [
            s.config.instances[0]!.enabled,
            s.registry.get("demo-local"),
            s.objectRegistry.revision,
            retirements,
        ],
        [true, s.original, 0, 0],
    );
    s.original.lifecycle.acquireLease().release();
    await s.coordinator.assertInstanceCleanupSettled("demo-local", false);

    failWrite = false;
    const disabled = (await s.coordinator.disableInstance({
        instanceName: "demo-local",
    })) as Record<string, unknown>;
    assert.deepEqual(
        [
            disabled.cleanupPending,
            s.config.instances[0]!.enabled,
            s.registry.get("demo-local"),
            retirements,
        ],
        [false, false, undefined, 1],
    );
    assert.ok(s.objectRegistry.revision > 0);
    s.objectRegistry.dispose();
});
