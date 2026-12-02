import assert from "node:assert/strict";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionManifest,
} from "@portable-devshell/extension";

import { ExtensionGeneration, type ExtensionGenerationLease } from "../../../../../src/extension/registration/Generation.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";
import { cliNativeCommandsExtensionPointDefinition } from "../../../../../src/extension/api/point/cli/Declaration.ts";
import { ExtensionPointRegistry } from "../../../../../src/extension/registration/PointRegistry.ts";
import {
    ExtensionHost,
    type ExtensionGenerationLoader,
} from "../../../../../src/extension/host/index.ts";
import {
    cloneExtensionRegistry,
    type ExtensionRegistrySnapshot,
} from "../../../../../src/extension/state/Model.ts";
import type { ExtensionRegistryPort } from "../../../../../src/extension/state/Store.ts";
import { createCoreConfigRegistry } from "../../../../../src/config/domain/Registry.ts";
import { ExtensionChangeHub } from "../../../../../src/extension/manager/Change.ts";
import { readExtensionSnapshot } from "../../../../../src/extension/manager/Snapshot.ts";

class MemoryRegistry implements ExtensionRegistryPort {
    beforeWrite?: (snapshot: ExtensionRegistrySnapshot) => Promise<void> | void;
    value: ExtensionRegistrySnapshot;

    constructor(value: ExtensionRegistrySnapshot) {
        this.value = cloneExtensionRegistry(value);
    }

    async read(): Promise<ExtensionRegistrySnapshot> {
        return cloneExtensionRegistry(this.value);
    }

    async write(snapshot: ExtensionRegistrySnapshot): Promise<void> {
        await this.beforeWrite?.(snapshot);
        this.value = cloneExtensionRegistry(snapshot);
    }
}

function manifest(
    id: string,
    generation: string,
    activation: ExtensionManifest["activation"] = "lazy",
): ExtensionManifest {
    return {
        activation,
        apiVersion: EXTENSION_API_VERSION,
        capabilities: [],
        entry: "extension.mjs",
        extensions: {
            "cli.native-commands": [{ id, title: id }],
        },
        hostDependencies: {},
        id,
        name: id,
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
        version: generation,
    };
}

function configuredManifest(id: string, generation: string): ExtensionManifest {
    return {
        ...manifest(id, generation),
        config: {
            default: { enabled: false },
            schema: {
                properties: { enabled: { type: "boolean" } },
                required: ["enabled"],
                type: "object",
            },
        },
    };
}

function unregisteredManifest(
    id: string,
    generation: string,
): ExtensionManifest {
    return { ...manifest(id, generation), extensions: {} };
}

function createLoader(
    load: ExtensionGenerationLoader["load"],
    readManifest: ExtensionGenerationLoader["readManifest"] = async (
        id,
        generation,
    ) => manifest(id, generation),
): ExtensionGenerationLoader {
    return {
        load,
        points: new ExtensionPointRegistry([
            cliNativeCommandsExtensionPointDefinition,
        ]),
        readManifest,
    };
}

function generation(
    id: string,
    name: string,
    handler: () => Promise<string> | string,
    disposed: string[],
    activation: ExtensionManifest["activation"] = "lazy",
): ExtensionGeneration {
    return new ExtensionGeneration({
        dispose: async () => {
            disposed.push(name);
        },
        generation: name,
        manifest: manifest(id, name, activation),
        registrations: new ExtensionRegistrationSet([
            {
                binding: async () => await handler(),
                declaration: { id, title: id },
                id,
                pointId: "cli.native-commands",
            },
        ]),
    });
}

function unregisteredGeneration(
    id: string,
    name: string,
    dispose: () => Promise<void>,
    retireInstanceHostResources?: (instance: string) => Promise<void>,
    instanceGenerationRetired?: (event: { instance: string }) => Promise<void>,
): ExtensionGeneration {
    return new ExtensionGeneration({
        dispose,
        generation: name,
        manifest: {
            ...manifest(id, name),
            extensions: {},
        },
        registrations: new ExtensionRegistrationSet([]),
        ...(retireInstanceHostResources === undefined
            ? {}
            : { retireInstanceHostResources }),
        ...(instanceGenerationRetired === undefined
            ? {}
            : { instanceGenerationRetired }),
    });
}

async function commandText(
    host: ExtensionHost,
    id: string,
    _requestId: string,
): Promise<string> {
    const { lease, registration } = await host.acquireRegistration(
        "cli.native-commands",
        id,
    );
    try {
        assert.equal(typeof registration.binding, "function");
        return await (registration.binding as () => Promise<string>)();
    } finally {
        lease.release();
    }
}

test("Extension host publishes Config domains with the static catalog lifecycle", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const configRegistry = createCoreConfigRegistry();
    const host = new ExtensionHost({
        configRegistry,
        loader: createLoader(
            async () => {
                throw new Error("lazy Config catalog must not activate code");
            },
            async (id, generation) => configuredManifest(id, generation),
        ),
        registry,
    });

    await host.start();
    assert.deepEqual(configRegistry.require("example").owner, {
        extensionId: "example",
        generation: "a",
        kind: "extension",
    });

    await host.disable("example");
    assert.equal(configRegistry.get("example"), undefined);

    await host.enable("example");
    assert.deepEqual(configRegistry.require("example").owner, {
        extensionId: "example",
        generation: "a",
        kind: "extension",
    });

    await host.stop();
    assert.equal(configRegistry.get("example"), undefined);
});

test("Extension host swaps atomically while an old in-flight request drains on its original generation", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "a",
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
    });
    const loader = createLoader(async (id, name) => {
        if (name === "a") {
            return generation(
                id,
                name,
                async () => {
                    await oldGate;
                    return "old";
                },
                disposed,
            );
        }
        return generation(id, name, () => "new", disposed);
    });
    const host = new ExtensionHost({ loader, registry });
    await host.start();

    const oldRequest = commandText(host, "example", "old-request");
    await host.activateGeneration("example", "b");

    assert.equal(await commandText(host, "example", "new-request"), "new");
    assert.equal(disposed.length, 0);
    const record = (await host.list())[0]!;
    assert.equal(record.activeGeneration, "b");
    assert.deepEqual(record.retired, [
        { generation: "a", inFlight: 1, state: "draining" },
    ]);

    releaseOld();
    assert.equal(await oldRequest, "old");
    await waitFor(() => disposed.includes("a"));
    assert.deepEqual(disposed, ["a"]);
    await host.stop();
});

test("Extension host rejects a static registration conflict before loading candidate code", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            first: { enabled: true, selectedGeneration: "a" },
            second: { enabled: false, selectedGeneration: "b" },
        },
        schemaVersion: 1,
    });
    const loaded: string[] = [];
    const loader = createLoader(
        async (id, name) => {
            loaded.push(`${id}:${name}`);
            return generation(id, name, () => id, []);
        },
        async (id, name) =>
            id === "second"
                ? {
                      ...manifest(id, name),
                      extensions: {
                          "cli.native-commands": [
                              { id: "first", title: "Conflicting" },
                          ],
                      },
                  }
                : manifest(id, name),
    );
    const host = new ExtensionHost({ loader, registry });
    await host.start();

    await assert.rejects(
        host.activateGeneration("second", "b"),
        /registration conflict for cli\.native-commands\/first: second and first/u,
    );
    assert.deepEqual(loaded, []);
    await host.stop();
});

test("Extension candidate failure leaves the active generation and registry selection untouched", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "a",
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    const loader = createLoader(async (id, name) => {
        if (name === "bad") throw new Error("candidate failed");
        return generation(id, name, () => name, disposed);
    });
    const host = new ExtensionHost({ loader, registry });
    await host.start();
    assert.equal(await commandText(host, "example", "activate-old"), "a");
    await assert.rejects(
        host.activateGeneration("example", "bad"),
        /candidate failed/u,
    );
    assert.equal(await commandText(host, "example", "still-old"), "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    await host.stop();
});

test("Extension manifest identity mismatch preserves candidate cleanup failure", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({
        loader: createLoader(async (_id, name) =>
            unregisteredGeneration("other", name, async () => {
                throw new Error("mismatched candidate cleanup failed");
            }),
        ),
        registry,
    });
    await host.start();

    await assert.rejects(
        host.activateGeneration("example", "b"),
        (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(
                error.errors.map((entry) => (entry as Error).message),
                [
                    "Extension generation b declares id other, expected example.",
                    "mismatched candidate cleanup failed",
                ],
            );
            return true;
        },
    );
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension candidate fault during registry commit rolls back selection and preserves the old active generation", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "a",
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    let candidateB: ExtensionGeneration | undefined;
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            const candidate = generation(id, name, () => name, disposed);
            if (name === "b") candidateB = candidate;
            return candidate;
        }),
        registry,
    });
    await host.start();
    assert.equal(await commandText(host, "example", "activate-old"), "a");
    registry.beforeWrite = (snapshot) => {
        if (snapshot.extensions.example?.selectedGeneration !== "b") return;
        registry.beforeWrite = undefined;
        candidateB!.fault(new Error("candidate crashed during commit"));
    };

    await assert.rejects(
        host.activateGeneration("example", "b"),
        /candidate crashed during commit/u,
    );
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    assert.equal(await commandText(host, "example", "old-still-active"), "a");
    assert.ok(disposed.includes("b"));
    await host.stop();
});

test("Extension registry commit failure preserves candidate cleanup failure", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "a",
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            if (name !== "b") return generation(id, name, () => name, []);
            return unregisteredGeneration(id, name, async () => {
                throw new Error("candidate cleanup failed");
            });
        }),
        registry,
    });
    await host.start();
    assert.equal(await commandText(host, "example", "activate-old"), "a");
    registry.beforeWrite = (snapshot) => {
        if (snapshot.extensions.example?.selectedGeneration === "b")
            throw new Error("registry write failed");
    };

    await assert.rejects(
        host.activateGeneration("example", "b"),
        (error: unknown) =>
            error instanceof AggregateError &&
            error.errors
                .map((candidate) =>
                    candidate instanceof Error
                        ? candidate.message
                        : String(candidate),
                )
                .join("|") === "registry write failed|candidate cleanup failed",
    );
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension first-use activation falls back to last-known-good when the selected candidate faults", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "broken",
            },
        },
        schemaVersion: 1,
    });
    const loaded: string[] = [];
    let broken: ExtensionGeneration | undefined;
    registry.beforeWrite = (snapshot) => {
        if (
            snapshot.extensions.example?.selectedGeneration !== "broken" ||
            broken === undefined
        )
            return;
        registry.beforeWrite = undefined;
        broken.fault(new Error("selected candidate crashed"));
    };
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            loaded.push(name);
            const candidate = generation(id, name, () => name, []);
            if (name === "broken") broken = candidate;
            return candidate;
        }),
        registry,
    });

    await host.start();

    assert.deepEqual(loaded, []);
    assert.equal((await host.list())[0]?.state, "installed");
    assert.equal(await commandText(host, "example", "lazy-fallback"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "good");
    assert.equal((await host.list())[0]?.activeGeneration, "good");
    await host.stop();
});

test("Extension host eagerly activates only generations whose manifest requests eager activation", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            eager: { enabled: true, selectedGeneration: "a" },
            lazy: { enabled: true, selectedGeneration: "b" },
        },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(`${id}:${name}`);
                return generation(
                    id,
                    name,
                    () => `${id}:${name}`,
                    disposed,
                    id === "eager" ? "eager" : "lazy",
                );
            },
            async (id, name) =>
                manifest(id, name, id === "eager" ? "eager" : "lazy"),
        ),
        registry,
    });

    await host.start();

    assert.deepEqual(loaded, ["eager:a"]);
    const records = await host.list();
    assert.equal(
        records.find((record) => record.id === "eager")?.state,
        "active",
    );
    assert.equal(
        records.find((record) => record.id === "lazy")?.state,
        "installed",
    );
    assert.equal(await commandText(host, "lazy", "lazy-first-use"), "lazy:b");
    assert.deepEqual(loaded, ["eager:a", "lazy:b"]);
    await host.stop();
});

test("opt-in lazy generation retires only after the last lease is idle and reactivates without changing its catalog", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const registry = new MemoryRegistry({ extensions: { example: { enabled: true, selectedGeneration: "a" } }, schemaVersion: 1 });
    const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
    const changeHub = new ExtensionChangeHub();
    let loaded = 0;
    let disposed = 0;
    const host = new ExtensionHost({
        registry, changeHub,
        loader: createLoader(async () => {
            loaded++;
            return new ExtensionGeneration({
                generation: "a", manifest: declared,
                registrations: new ExtensionRegistrationSet([{ binding: () => "ready", declaration: { id: "example", title: "example" }, id: "example", pointId: "cli.native-commands" }]),
                dispose: async () => { disposed++; },
            });
        }, async () => declared),
    });
    const leases: ExtensionGenerationLease[] = [];
    const acquire = async () => {
        const result = await host.acquireRegistration("cli.native-commands", "example");
        leases.push(result.lease);
        return result;
    };
    try {
        await host.start();
        const first = await acquire();
        const second = await acquire();
        first.lease.release();
        t.mock.timers.tick(1000);
        assert.equal(disposed, 0);
        assert.equal(second.lease.retirementSignal.aborted, false);
        second.lease.release();
        t.mock.timers.tick(99);
        const third = await acquire();
        third.lease.release();
        t.mock.timers.tick(1);
        assert.equal(disposed, 0);
        t.mock.timers.tick(99);
        const publicState = await host.readPublicState((state) => state);
        assert.equal(disposed, 1);
        assert.equal(loaded, 1);
        assert.equal(publicState.extensions[0]?.state, "installed");
        assert.equal(host.listDeclarations("cli.native-commands").length, 1);
        assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
        assert.equal(registry.value.extensions.example?.enabled, true);
        const fresh = await acquire();
        assert.notEqual(fresh.lease.retirementSignal, second.lease.retirementSignal);
        assert.equal(fresh.lease.retirementSignal.aborted, false);
        assert.equal(loaded, 2);
    } finally {
        for (const lease of leases) lease.release();
        await host.stop();
    }
    assert.equal(disposed, 2);
});

test("idle retirement failure is drained before loading the same generation again", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const warning = t.mock.method(console, "warn", () => undefined);
    const registry = new MemoryRegistry({ extensions: { example: { enabled: true, selectedGeneration: "a" } }, schemaVersion: 1 });
    const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
    let loaded = 0;
    let disposed = 0;
    const host = new ExtensionHost({
        registry, changeHub: new ExtensionChangeHub(),
        loader: createLoader(async () => {
            loaded++;
            if (loaded === 2) assert.equal(disposed, 2);
            return new ExtensionGeneration({
                generation: "a", manifest: declared,
                registrations: new ExtensionRegistrationSet([{ binding: () => "ready", declaration: { id: "example", title: "example" }, id: "example", pointId: "cli.native-commands" }]),
                dispose: async () => {
                    disposed++;
                    if (disposed === 1) throw new Error("fixture retirement failure");
                },
            });
        }, async () => declared),
    });
    try {
        await host.start();
        const first = await host.acquireRegistration("cli.native-commands", "example");
        first.lease.release();
        t.mock.timers.tick(100);
        await host.readPublicState((state) => state);
        assert.equal(disposed, 1);
        assert.equal((await host.list())[0]?.retired[0]?.state, "dispose-failed");
        const fresh = await host.acquireRegistration("cli.native-commands", "example");
        fresh.lease.release();
        assert.equal(loaded, 2);
        assert.equal(disposed, 2);
        assert.deepEqual((await host.list())[0]?.retired, []);
        assert.equal(warning.mock.callCount(), 1);
    } finally {
        await host.stop();
    }
});

test("idle retirement failure is still drained before same-generation reactivation after disable removes the catalog", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "warn", () => undefined);
    const registry = new MemoryRegistry({ extensions: { example: { enabled: true, selectedGeneration: "a" } }, schemaVersion: 1 });
    const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
    let loaded = 0;
    let disposed = 0;
    const host = new ExtensionHost({
        registry, changeHub: new ExtensionChangeHub(),
        loader: createLoader(async () => {
            loaded++;
            if (loaded === 2) assert.equal(disposed, 2);
            return new ExtensionGeneration({
                generation: "a", manifest: declared,
                registrations: new ExtensionRegistrationSet([{ binding: () => "ready", declaration: { id: "example", title: "example" }, id: "example", pointId: "cli.native-commands" }]),
                dispose: async () => {
                    disposed++;
                    if (disposed === 1) throw new Error("fixture retirement failure");
                },
            });
        }, async () => declared),
    });
    try {
        await host.start();
        const first = await host.acquireRegistration("cli.native-commands", "example");
        first.lease.release();
        t.mock.timers.tick(100);
        await host.readPublicState((state) => state);
        assert.equal((await host.list())[0]?.retired[0]?.state, "dispose-failed");
        await host.disable("example");
        assert.equal(host.listDeclarations("cli.native-commands").length, 0);
        await host.activateGeneration("example", "a");
        assert.equal(loaded, 2);
        assert.equal(disposed, 2);
        assert.deepEqual((await host.list())[0]?.retired, []);
    } finally {
        await host.stop();
    }
});

test("Extension host can defer eager startup activation when shouldActivateEager returns false", async () => {
    const registry = new MemoryRegistry({
        extensions: { access: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const declared = { ...manifest("access", "a"), activation: "eager" as const };
    let loaded = 0;
    const host = new ExtensionHost({
        registry,
        shouldActivateEager: () => false,
        loader: createLoader(
            async () => {
                loaded += 1;
                return new ExtensionGeneration({
                    generation: "a",
                    manifest: declared,
                    registrations: new ExtensionRegistrationSet([
                        {
                            binding: () => "ready",
                            declaration: { id: "access", title: "access" },
                            id: "access",
                            pointId: "cli.native-commands",
                        },
                    ]),
                    dispose: async () => {},
                });
            },
            async () => declared,
        ),
    });
    try {
        await host.start();
        assert.equal(loaded, 0);
        assert.equal(host.listDeclarations("cli.native-commands").length, 1);
        const leased = await host.acquireRegistration("cli.native-commands", "access");
        leased.lease.release();
        assert.equal(loaded, 1);
    } finally {
        await host.stop();
    }
});

test("Extension eager startup fallback honors a lazy last-known-good activation policy", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "broken",
            },
        },
        schemaVersion: 1,
    });
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(name);
                if (name === "broken") throw new Error("broken eager runtime");
                return generation(id, name, () => "good", [], "lazy");
            },
            async (id, name) =>
                manifest(id, name, name === "broken" ? "eager" : "lazy"),
        ),
        registry,
    });

    await host.start();

    assert.deepEqual(loaded, ["broken"]);
    const installed = (await host.list())[0]!;
    assert.equal(installed.selectedGeneration, "good");
    assert.equal(installed.activeGeneration, undefined);
    assert.equal(installed.state, "installed");
    assert.equal(await commandText(host, "example", "lazy-lkg"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
    await host.stop();
});

test("Extension lazy activation does not treat registry persistence failure as a last-known-good candidate failure", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "selected",
            },
        },
        schemaVersion: 1,
    });
    const loaded: string[] = [];
    registry.beforeWrite = () => {
        throw new Error("registry disk failure");
    };
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            loaded.push(name);
            return generation(id, name, () => name, []);
        }),
        registry,
    });

    await host.start();

    assert.deepEqual(loaded, []);
    await assert.rejects(
        commandText(host, "example", "registry-failure"),
        /registry disk failure/u,
    );
    assert.deepEqual(loaded, ["selected"]);
    const record = (await host.list())[0]!;
    assert.equal(record.state, "failed");
    assert.match(record.failure?.message ?? "", /registry disk failure/u);
    assert.equal(
        registry.value.extensions.example?.selectedGeneration,
        "selected",
    );
    await host.stop();
});

test("Extension startup catalogs last-known-good when the selected manifest is unavailable without activating code", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            bad: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "broken",
            },
            healthy: { enabled: true, selectedGeneration: "v1" },
        },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    const loaded: string[] = [];
    const manifestReads: string[] = [];
    const loader = createLoader(
        async (id, name) => {
            loaded.push(`${id}:${name}`);
            return generation(id, name, () => `${id}:${name}`, disposed);
        },
        async (id, name) => {
            manifestReads.push(`${id}:${name}`);
            if (id === "bad" && name === "broken")
                throw new Error("broken manifest");
            return manifest(id, name);
        },
    );
    const host = new ExtensionHost({ loader, registry });

    await host.start();

    const records = await host.list();
    assert.deepEqual(loaded, []);
    assert.deepEqual(manifestReads, ["bad:broken", "bad:good", "healthy:v1"]);
    assert.deepEqual(
        host.listDeclarations("cli.native-commands").map((registration) => ({
            extensionId: registration.extensionId,
            id: registration.id,
        })),
        [
            { extensionId: "bad", id: "bad" },
            { extensionId: "healthy", id: "healthy" },
        ],
    );
    assert.deepEqual(loaded, []);
    assert.equal(
        records.find((record) => record.id === "bad")?.activeGeneration,
        undefined,
    );
    assert.equal(
        records.find((record) => record.id === "bad")?.state,
        "installed",
    );
    assert.equal(
        records.find((record) => record.id === "healthy")?.activeGeneration,
        undefined,
    );
    assert.equal(
        records.find((record) => record.id === "healthy")?.state,
        "installed",
    );
    assert.equal(registry.value.extensions.bad?.selectedGeneration, "good");
    assert.equal(
        registry.value.extensions.bad?.lastKnownGoodGeneration,
        "good",
    );
    assert.equal(await commandText(host, "bad", "activate-bad"), "bad:good");
    assert.equal(
        await commandText(host, "healthy", "activate-healthy"),
        "healthy:v1",
    );
    assert.deepEqual(loaded, ["bad:good", "healthy:v1"]);
    await host.stop();
});

test("Extension disable removes new routing immediately while a leased old generation drains", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) =>
            generation(
                id,
                name,
                async () => {
                    await gate;
                    return "done";
                },
                disposed,
            ),
        ),
        registry,
    });
    await host.start();
    const active = commandText(host, "example", "leased");

    await host.disable("example");
    await assert.rejects(
        host.acquireRegistration("cli.native-commands", "example"),
        /No Extension registration/u,
    );
    assert.equal((await host.list())[0]?.state, "disabled");
    release();
    await active;
    await waitFor(() => disposed.includes("a"));
    await host.stop();
});

test("Extension enable validates and publishes the static catalog without activating code", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    let manifestFailure = true;
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(name);
                return generation(id, name, () => "enabled", []);
            },
            async (id, name) => {
                if (manifestFailure) throw new Error("enable manifest failed");
                return manifest(id, name);
            },
        ),
        registry,
    });
    await host.start();

    await assert.rejects(host.enable("example"), /enable manifest failed/u);
    assert.equal(registry.value.extensions.example?.enabled, false);
    assert.equal((await host.list())[0]?.state, "disabled");
    assert.deepEqual(loaded, []);

    manifestFailure = false;
    await host.enable("example");
    assert.equal(registry.value.extensions.example?.enabled, true);
    assert.equal((await host.list())[0]?.state, "installed");
    assert.deepEqual(loaded, []);
    assert.equal(await commandText(host, "example", "enabled"), "enabled");
    assert.deepEqual(loaded, ["a"]);
    assert.equal((await host.list())[0]?.state, "active");
    await host.stop();
});

test("Extension enable immediately activates an eager generation", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(name);
                return generation(id, name, () => "enabled", [], "eager");
            },
            async (id, name) => manifest(id, name, "eager"),
        ),
        registry,
    });
    await host.start();

    await host.enable("example");

    assert.deepEqual(loaded, ["a"]);
    assert.equal(registry.value.extensions.example?.enabled, true);
    assert.equal((await host.list())[0]?.state, "active");
    assert.equal(
        await commandText(host, "example", "already-active"),
        "enabled",
    );
    assert.deepEqual(loaded, ["a"]);
    await host.stop();
});

test("selecting a new generation preserves a disabled Extension state", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) =>
            generation(id, name, () => name, []),
        ),
        registry,
    });
    await host.start();

    await host.selectGeneration("example", "b");

    assert.equal(registry.value.extensions.example?.enabled, false);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "b");
    const record = (await host.list())[0]!;
    assert.equal(record.enabled, false);
    assert.equal(record.state, "disabled");
    assert.equal(record.selectedGeneration, "b");
    await assert.rejects(
        host.acquireRegistration("cli.native-commands", "example"),
        /No Extension registration/u,
    );
    await host.stop();
});

test("selecting an eager generation retires validation runtime before publishing a fresh steady-state runtime", async () => {
    const registry = new MemoryRegistry({
        extensions: {},
        schemaVersion: 1,
    });
    const disposed: string[] = [];
    let loads = 0;
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loads += 1;
                return generation(id, name, () => name, disposed, "eager");
            },
            async (id, name) => manifest(id, name, "eager"),
        ),
        registry,
    });
    await host.start();

    await host.selectGeneration("example", "a");

    assert.equal(loads, 2);
    assert.deepEqual(disposed, ["a"]);
    const record = (await host.list())[0]!;
    assert.equal(record.activeGeneration, "a");
    assert.equal(record.selectedGeneration, "a");
    assert.equal(record.state, "active");
    assert.equal(await commandText(host, "example", "steady-state"), "a");
    assert.equal(loads, 2);
    await host.stop();
    assert.deepEqual(disposed, ["a", "a"]);
});

test("Extension host replaces a faulted sandbox generation without changing selection or replaying commands", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    let loaded: ExtensionGeneration | undefined;
    const disposed: string[] = [];
    let loads = 0;
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            loads++;
            loaded = generation(id, name, () => "ok", disposed);
            return loaded;
        }),
        registry,
    });
    await host.start();
    assert.equal(await commandText(host, "example", "activate"), "ok");
    loaded!.fault(new Error("sandbox OOM"));

    assert.equal(await commandText(host, "example", "after-recovery"), "ok");
    const record = (await host.list())[0]!;
    assert.equal(record.state, "active");
    assert.equal(record.activeGeneration, "a");
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal(loads, 2);
    await host.stop();
    assert.deepEqual(disposed, ["a", "a"]);
});

test("Extension host can recover after a transient sandbox rebuild failure without restarting Control", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    let loaded: ExtensionGeneration | undefined;
    let loads = 0;
    const disposed: string[] = [];
    const warnings = [] as unknown[][];
    const warning = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
        const host = new ExtensionHost({
            loader: createLoader(async (id, name) => {
                loads++;
                if (loads === 2) throw new Error("temporary sandbox initialization failure");
                loaded = generation(id, name, () => "recovered", disposed);
                return loaded;
            }),
            registry,
        });
        await host.start();
        assert.equal(await commandText(host, "example", "start"), "recovered");
        loaded!.fault(new Error("worker health probe timed out"));
        await assert.rejects(
            host.acquireRegistration("cli.native-commands", "example"),
            /worker health probe timed out|temporary sandbox initialization failure/u,
        );
        await new Promise((resolve) => setTimeout(resolve, 270));
        assert.equal(await commandText(host, "example", "retry"), "recovered");
        assert.equal(loads, 3);
        assert.equal((await host.list())[0]?.state, "active");
        await host.stop();
        assert.deepEqual(disposed, ["a", "a"]);
    } finally {
        console.warn = warning;
    }
});

test("Extension host waits for every instance resource retirement even when another generation fails", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            failing: { enabled: true, selectedGeneration: "a" },
            healthy: { enabled: true, selectedGeneration: "a" },
        },
        schemaVersion: 1,
    });
    let releaseHealthy!: () => void;
    const healthyGate = new Promise<void>((resolve) => {
        releaseHealthy = resolve;
    });
    let healthyCompleted = false;
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGeneration(
                    id,
                    name,
                    async () => undefined,
                    id === "healthy"
                        ? async () => {
                              await healthyGate;
                              healthyCompleted = true;
                          }
                        : async () => {
                              throw new Error("resource retirement failed");
                          },
                ),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();
    await host.reload("failing");
    await host.reload("healthy");

    let settled = false;
    const retirement = host
        .retireInstanceGeneration("local")
        .then(
            () => ({ error: undefined }),
            (error: unknown) => ({ error }),
        )
        .finally(() => {
            settled = true;
        });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(healthyCompleted, false);

    releaseHealthy();
    const result = await retirement;
    assert.equal(healthyCompleted, true);
    assert.ok(result.error instanceof AggregateError);
    assert.ok(
        result.error.errors.some(
            (error) =>
                error instanceof Error &&
                /failed to retire host-managed resources/u.test(
                    error.message,
                ) &&
                error.cause instanceof Error &&
                /resource retirement failed/u.test(error.cause.message),
        ),
    );
    await host.stop();
});

test("Extension host broadcasts Instance generation retirement separately from host-managed cleanup", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            one: { enabled: true, selectedGeneration: "a" },
            two: { enabled: true, selectedGeneration: "a" },
        },
        schemaVersion: 1,
    });
    const events: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGeneration(
                    id,
                    name,
                    async () => undefined,
                    undefined,
                    async (event) => {
                        events.push(`${id}:${event.instance}`);
                    },
                ),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();
    await host.reload("one");
    await host.reload("two");

    await host.retireInstanceGeneration("local");

    assert.deepEqual(events.sort(), ["one:local", "two:local"]);
    await host.stop();
});

test("Extension host reclaims host resources after an Instance generation notification fails", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const events: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGeneration(
                    id,
                    name,
                    async () => undefined,
                    async (instance) => {
                        events.push(`resources:${instance}`);
                    },
                    async (event) => {
                        events.push(`extension:${event.instance}`);
                        throw new Error("notification failed");
                    },
                ),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();
    await host.reload("example");

    await assert.rejects(
        host.retireInstanceGeneration("local"),
        /failed to handle Instance generation retirement/u,
    );

    assert.deepEqual(events, ["extension:local", "resources:local"]);
    await host.stop();
});

test("Extension host retains a failed generation until explicit cleanup really succeeds", async () => {
    let available = false;
    let attempts = 0;
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGeneration(id, name, async () => {
                    attempts++;
                    if (!available) throw new Error("fast dispose failure");
                }),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();
    await host.reload("example");
    await host.disable("example");
    await new Promise<void>((resolve) => setImmediate(resolve));

    await assert.rejects(
        host.forget("example"),
        /still has active or draining generations/u,
    );
    await assert.rejects(host.waitForDrain("example"), (error: unknown) =>
        aggregateContains(error, /fast dispose failure/u),
    );
    await assert.rejects(host.waitForDrain("example"), (error: unknown) =>
        aggregateContains(error, /fast dispose failure/u),
    );
    assert.equal(attempts, 3);
    assert.deepEqual((await host.list())[0]!.retired, [{ generation: "a", inFlight: 0, state: "dispose-failed" }]);
    await assert.rejects(host.forget("example"), /still has active or draining generations/u);
    available = true;
    await host.waitForDrain("example");
    assert.equal(attempts, 4);
    await host.forget("example");
    assert.deepEqual(await host.list(), []);
    await host.stop();
});

test("Extension host stop reports a retirement failure even when it settles before the stop snapshot", async () => {
    const registry = new MemoryRegistry({
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGeneration(id, name, async () => {
                    throw new Error("stop dispose failure");
                }),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();
    await host.reload("example");

    await assert.rejects(host.stop(), (error: unknown) =>
        aggregateContains(error, /stop dispose failure/u),
    );
});

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for Extension state transition.");
}

function aggregateContains(error: unknown, pattern: RegExp): boolean {
    return (
        error instanceof AggregateError &&
        error.errors.some(
            (candidate) =>
                candidate instanceof Error && pattern.test(candidate.message),
        )
    );
}

test("Extension host snapshots public visibility atomically and ignores retirement chatter", async () => {
    const registry = new MemoryRegistry({
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "a",
                selectedGeneration: "a",
            },
        },
        schemaVersion: 1,
    });
    const changes = new ExtensionChangeHub();
    const host = new ExtensionHost({
        changeHub: changes,
        loader: createLoader(
            async (id, name) => unregisteredGeneration(id, name, async () => {}),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry,
    });
    await host.start();

    let disablePromise!: Promise<void>;
    const beforeDisable = await readExtensionSnapshot(host, () => {
        disablePromise = host.disable("example");
        return { tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true };
    });
    await disablePromise;

    assert.equal(beforeDisable.extensions[0]?.enabled, true);
    assert.equal(beforeDisable.extensions[0]?.state, "installed");
    assert.equal("retired" in (beforeDisable.extensions[0] ?? {}), false);
    const afterDisable = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.equal(afterDisable.extensions[0]?.enabled, false);
    assert.equal(afterDisable.revision, beforeDisable.revision + 1);

    await host.enable("example");
    await host.reload("example");
    const revision = changes.revision;
    await host.reload("example");
    const afterRetirement = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.equal(afterRetirement.revision, revision);
    assert.equal("retired" in (afterRetirement.extensions[0] ?? {}), false);
    await host.stop();
});

test("Extension host publishes runtime faults and subsequent automatic recovery as snapshot changes", async () => {
    let activeGeneration: ExtensionGeneration | undefined;
    const changes = new ExtensionChangeHub();
    const host = new ExtensionHost({
        changeHub: changes,
        loader: createLoader(
            async (id, name) => {
                const loaded = unregisteredGeneration(id, name, async () => {});
                activeGeneration = loaded;
                return loaded;
            },
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry: new MemoryRegistry({
            extensions: {
                example: {
                    enabled: true,
                    lastKnownGoodGeneration: "a",
                    selectedGeneration: "a",
                },
            },
            schemaVersion: 1,
        }),
    });
    await host.start();
    await host.reload("example");
    const beforeFault = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.ok(activeGeneration);
    activeGeneration.fault(new Error("runtime fault"));
    const afterFault = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.equal(afterFault.extensions[0]?.state, "active");
    assert.equal(afterFault.extensions[0]?.failure, undefined);
    assert.equal(afterFault.revision, beforeFault.revision + 2);
    await host.stop();
});

test("Extension retirement disposal failures stay out of public snapshot revisions", async () => {
    const changes = new ExtensionChangeHub();
    let disposeCount = 0;
    const host = new ExtensionHost({
        changeHub: changes,
        loader: createLoader(
            async (id, name) => unregisteredGeneration(id, name, async () => {
                disposeCount += 1;
                if (disposeCount === 1)
                    throw new Error("retired generation dispose failure");
            }),
            async (id, name) => unregisteredManifest(id, name),
        ),
        registry: new MemoryRegistry({
            extensions: {
                example: {
                    enabled: true,
                    lastKnownGoodGeneration: "a",
                    selectedGeneration: "a",
                },
            },
            schemaVersion: 1,
        }),
    });
    await host.start();
    await host.reload("example");
    const beforeRetirement = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    await host.reload("example");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const afterRetirement = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.equal(afterRetirement.revision, beforeRetirement.revision);
    assert.equal(afterRetirement.extensions[0]?.state, "active");
    await host.waitForDrain("example");
    assert.equal(disposeCount, 2);
    assert.deepEqual((await host.list())[0]!.retired, []);
    await host.stop();
});

test("Extension host stop publishes lazy catalog visibility removal", async () => {
    const changes = new ExtensionChangeHub();
    const host = new ExtensionHost({
        changeHub: changes,
        loader: createLoader(
            async () => { throw new Error("lazy catalog must not load runtime code"); },
        ),
        registry: new MemoryRegistry({
            extensions: {
                example: {
                    enabled: true,
                    selectedGeneration: "a",
                },
            },
            schemaVersion: 1,
        }),
    });
    await host.start();
    const snapshot = await readExtensionSnapshot(host, () => ({
        tuiPages: [], tuiSupported: true, webApplications: [], webPages: [], webSupported: true,
    }));
    assert.equal(snapshot.extensions[0]?.state, "installed");
    assert.deepEqual(host.listDeclarations("cli.native-commands").map(({ extensionId }) => extensionId), ["example"]);
    const revision = changes.revision;
    await host.stop();
    assert.equal(changes.revision, revision + 1);
});
