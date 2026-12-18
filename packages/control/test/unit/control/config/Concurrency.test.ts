import assert from "node:assert/strict";
import test from "node:test";

import type { ControlConfig } from "@portable-devshell/shared";
import { ConfigEditorCoordinator } from "../../../../src/config/editor/index.ts";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import { InstanceCreateCoordinator } from "../../../../src/instance/editor/create/index.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { createDefaultControlConfig } from "@portable-devshell/shared";
import { buildTestInstanceRegistry, testRuntimeHooks } from "../../../support/InstanceRuntime.ts";

test("instance creation and endpoint updates share one configuration mutation boundary", async () => {
    let config = createDefaultControlConfig();
    const registry = buildTestInstanceRegistry(config);
    const objectRegistry = new ObjectRegistry();
    const mutations = {
        runExclusive: <T>(op: () => Promise<T>) =>
            objectRegistry.withResourceLock("config.toml", op),
    };
    let writeCount = 0;
    let releaseFirstWrite!: () => void;
    const firstWriteReleased = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
    });
    let firstWriteStarted!: () => void;
    const firstWriteObserved = new Promise<void>((resolve) => {
        firstWriteStarted = resolve;
    });
    const configStore = {
        async write(next: ControlConfig) {
            writeCount += 1;
            if (writeCount === 1) {
                firstWriteStarted();
                await firstWriteReleased;
            }
            config = next;
        },
    };
    const getConfig = () => config;
    const setConfig = (next: ControlConfig) => {
        config = next;
    };
    const engine = new ConfigEngine({
        configStore,
        getConfig,
        mutationRunner: mutations,
        runtimePreflight: { async assertAvailable() {} },
        setConfig,
    });
    const editor = new ConfigEditorCoordinator({ engine });
    const creator = new InstanceCreateCoordinator({
        ...testRuntimeHooks(),
        engine,
        objectRegistry,
        instanceRegistry: registry,
    });

    const endpointUpdate = editor.updateWebConfig({
        patch: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17910,
            publicBaseUrl: "http://127.0.0.1:17910",
        },
    });
    await firstWriteObserved;
    const instanceCreate = creator.createInstance({
        name: "concurrent-local",
        provider: "local",
    });

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writeCount, 1);
    releaseFirstWrite();
    await Promise.all([endpointUpdate, instanceCreate]);

    assert.equal(config.web.listenPort, 17910);
    assert.equal(config.web.enabled, true);
    assert.deepEqual(
        config.instances.map((instance) => instance.name),
        ["concurrent-local"],
    );
    assert.equal(writeCount, 2);
});

test("stale cleanup reconciliation during instance creation does not hold the configuration lock", async () => {
    let config = createDefaultControlConfig();
    const objectRegistry2 = new ObjectRegistry();
    const engine = new ConfigEngine({
        configStore: {
            async write(next) {
                config = next;
            },
        },
        getConfig: () => config,
        mutationRunner: {
            runExclusive: <T>(op: () => Promise<T>) =>
                objectRegistry2.withResourceLock("config.toml", op),
        },
        setConfig: (next) => {
            config = next;
        },
    });
    let started!: () => void;
    const observed = new Promise<void>((resolve) => {
        started = resolve;
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    const creator = new InstanceCreateCoordinator({
        ...testRuntimeHooks(),
        assertCleanupSettled: async (_instance, reconcile = true) => {
            if (!reconcile) return;
            started();
            await pending;
        },
        engine,
        objectRegistry: new ObjectRegistry(),
        instanceRegistry: buildTestInstanceRegistry(config),
    });
    const creating = creator.createInstance({
        enabled: false,
        name: "cleanup-waiting",
        provider: "local",
    });
    await observed;
    try {
        await Promise.race([
            new ConfigEditorCoordinator({ engine }).updateWebConfig({
                patch: {
                    enabled: true,
                    listenHost: "127.0.0.1",
                    listenPort: 17910,
                    publicBaseUrl: "http://127.0.0.1:17910",
                },
            }),
            new Promise<never>((_resolve, reject) =>
                setTimeout(() => reject(new Error("slow cleanup held global config lock")), 1500),
            ),
        ]);
        assert.equal(config.web.listenPort, 17910);
    } finally {
        release();
    }
    await creating;
    assert.ok(config.instances.some((instance) => instance.name === "cleanup-waiting"));
});
