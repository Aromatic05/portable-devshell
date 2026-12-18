import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionManifest } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";

import { createCoreConfigRegistry } from "../../../../../src/config/domain/Registry.ts";
import { capabilityObjectsExtensionPointDefinition } from "../../../../../src/extension/api/point/capability/index.ts";
import {
    ExtensionHost,
    type ExtensionGenerationLoader,
} from "../../../../../src/extension/host/index.ts";
import { ObjectRegistry } from "../../../../../src/object/Public.ts";
const snapOf = (host: ExtensionHost, catalogs: () => ReturnType<typeof emptyUi>) =>
    host.readPublicState(({ extensions, revision }) => ({ ...catalogs(), extensions, revision }));
import {
    ExtensionGeneration,
    type ExtensionGenerationLease,
} from "../../../../../src/extension/registration/Generation.ts";
import { ExtensionPointRegistry } from "../../../../../src/extension/registration/PointRegistry.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";
import type { ExtensionRegistrySnapshot } from "../../../../../src/extension/state/Model.ts";
import {
    capCtx,
    capDecl,
    capManifest,
    MemoryExtensionRegistry,
    waitFor,
} from "./SandboxHarness.ts";

const POINT = capabilityObjects.id;
const emptyUi = () => ({
    tuiPages: [],
    tuiSupported: true,
    webApplications: [],
    webPages: [],
    webSupported: true,
});
const memReg = (extensions: ExtensionRegistrySnapshot["extensions"]) =>
    new MemoryExtensionRegistry({ extensions, schemaVersion: 1 });
const manifest = (
    id: string,
    gen: string,
    activation: ExtensionManifest["activation"] = "lazy",
): ExtensionManifest => capManifest(id, gen, { activation });
const configuredManifest = (id: string, gen: string): ExtensionManifest => ({
    ...manifest(id, gen),
    config: {
        default: { enabled: false },
        schema: {
            properties: { enabled: { type: "boolean" } },
            required: ["enabled"],
            type: "object",
        },
    },
});
const emptyManifest = (id: string, gen: string): ExtensionManifest => ({
    ...manifest(id, gen),
    extensions: {},
});

function createLoader(
    load: ExtensionGenerationLoader["load"],
    readManifest: ExtensionGenerationLoader["readManifest"] = async (id, gen) => manifest(id, gen),
): ExtensionGenerationLoader {
    return {
        load,
        points: new ExtensionPointRegistry([capabilityObjectsExtensionPointDefinition]),
        readManifest,
    };
}

function generation(
    id: string,
    name: string,
    handler: () => Promise<string> | string,
    disposed: string[],
    activation: ExtensionManifest["activation"] = "lazy",
    extra?: Partial<ExtensionManifest>,
): ExtensionGeneration {
    const m = { ...manifest(id, name, activation), ...extra };
    return new ExtensionGeneration({
        dispose: async () => {
            disposed.push(name);
        },
        generation: name,
        manifest: m,
        registrations: new ExtensionRegistrationSet([
            {
                binding: { invoke: async () => await handler() } satisfies CodeObjectBinding,
                declaration: capDecl(id),
                id,
                pointId: POINT,
            },
        ]),
    });
}

function unregisteredGen(
    id: string,
    name: string,
    dispose: () => Promise<void>,
    retireInstanceHostResources?: (instance: string) => Promise<void>,
    instanceGenerationRetired?: (event: { instance: string }) => Promise<void>,
): ExtensionGeneration {
    return new ExtensionGeneration({
        dispose,
        generation: name,
        manifest: emptyManifest(id, name),
        registrations: new ExtensionRegistrationSet([]),
        ...(retireInstanceHostResources ? { retireInstanceHostResources } : {}),
        ...(instanceGenerationRetired ? { instanceGenerationRetired } : {}),
    });
}

async function invokeObj(host: ExtensionHost, id: string, requestId: string): Promise<string> {
    const { lease, registration } = await host.acquireRegistration(POINT, id);
    try {
        const binding = registration.binding as CodeObjectBinding;
        assert.equal(typeof binding.invoke, "function");
        return (await binding.invoke("run", {}, capCtx({ requestId }))) as string;
    } finally {
        lease.release();
    }
}

const aggregateContains = (error: unknown, pattern: RegExp) =>
    error instanceof AggregateError &&
    error.errors.some((c) => c instanceof Error && pattern.test(c.message));

test("Extension host publishes Config domains with the static catalog lifecycle", async () => {
    const configRegistry = createCoreConfigRegistry();
    const host = new ExtensionHost({
        configRegistry,
        loader: createLoader(
            async () => {
                throw new Error("lazy Config catalog must not activate code");
            },
            async (id, gen) => configuredManifest(id, gen),
        ),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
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
    const disposed: string[] = [];
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((r) => {
        releaseOld = r;
    });
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) =>
            name === "a"
                ? generation(
                      id,
                      name,
                      async () => {
                          await oldGate;
                          return "old";
                      },
                      disposed,
                  )
                : generation(id, name, () => "new", disposed),
        ),
        registry: memReg({
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        }),
    });
    await host.start();
    const oldRequest = invokeObj(host, "example", "old-request");
    await host.activateGeneration("example", "b");
    assert.equal(await invokeObj(host, "example", "new-request"), "new");
    assert.equal(disposed.length, 0);
    const record = (await host.list())[0]!;
    assert.equal(record.activeGeneration, "b");
    assert.deepEqual(record.retired, [{ generation: "a", inFlight: 1, state: "draining" }]);
    releaseOld();
    assert.equal(await oldRequest, "old");
    await waitFor(() => disposed.includes("a"));
    assert.deepEqual(disposed, ["a"]);
    await host.stop();
});

test("Extension host rejects a static registration conflict before loading candidate code", async () => {
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(`${id}:${name}`);
                return generation(id, name, () => id, []);
            },
            async (id, name) =>
                id === "second"
                    ? { ...manifest(id, name), extensions: { [POINT]: [capDecl("first")] } }
                    : manifest(id, name),
        ),
        registry: memReg({
            first: { enabled: true, selectedGeneration: "a" },
            second: { enabled: false, selectedGeneration: "b" },
        }),
    });
    await host.start();
    await assert.rejects(
        host.activateGeneration("second", "b"),
        /registration conflict for capability\.objects\/first: second and first/u,
    );
    assert.deepEqual(loaded, []);
    await host.stop();
});

test("Extension candidate failure leaves the active generation and registry selection untouched", async () => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
    });
    const disposed: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            if (name === "bad") throw new Error("candidate failed");
            return generation(id, name, () => name, disposed);
        }),
        registry,
    });
    await host.start();
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
    await assert.rejects(host.activateGeneration("example", "bad"), /candidate failed/u);
    assert.equal(await invokeObj(host, "example", "still-old"), "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    await host.stop();
});

test("Extension manifest identity mismatch preserves candidate cleanup failure", async () => {
    const host = new ExtensionHost({
        loader: createLoader(async (_id, name) =>
            unregisteredGen("other", name, async () => {
                throw new Error("mismatched candidate cleanup failed");
            }),
        ),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host.start();
    await assert.rejects(host.activateGeneration("example", "b"), (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(
            error.errors.map((e) => (e as Error).message),
            [
                "Extension generation b declares id other, expected example.",
                "mismatched candidate cleanup failed",
            ],
        );
        return true;
    });
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension candidate fault during registry commit rolls back selection and preserves the old active generation", async () => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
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
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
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
    assert.equal(await invokeObj(host, "example", "old-still-active"), "a");
    assert.ok(disposed.includes("b"));
    await host.stop();
});

test("Extension registry commit failure preserves candidate cleanup failure", async () => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
    });
    const host = new ExtensionHost({
        loader: createLoader(async (id, name) =>
            name !== "b"
                ? generation(id, name, () => name, [])
                : unregisteredGen(id, name, async () => {
                      throw new Error("candidate cleanup failed");
                  }),
        ),
        registry,
    });
    await host.start();
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
    registry.beforeWrite = (snapshot) => {
        if (snapshot.extensions.example?.selectedGeneration === "b")
            throw new Error("registry write failed");
    };
    await assert.rejects(
        host.activateGeneration("example", "b"),
        (e: unknown) =>
            e instanceof AggregateError &&
            e.errors.map((c) => (c instanceof Error ? c.message : String(c))).join("|") ===
                "registry write failed|candidate cleanup failed",
    );
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension first-use activation falls back to last-known-good when the selected candidate faults", async () => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "broken" },
    });
    const loaded: string[] = [];
    let broken: ExtensionGeneration | undefined;
    registry.beforeWrite = (snapshot) => {
        if (snapshot.extensions.example?.selectedGeneration !== "broken" || !broken) return;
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
    assert.equal(await invokeObj(host, "example", "lazy-fallback"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "good");
    assert.equal((await host.list())[0]?.activeGeneration, "good");
    await host.stop();
});

test("Extension host eagerly activates only generations whose manifest requests eager activation", async () => {
    const disposed: string[] = [],
        loaded: string[] = [];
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
            async (id, name) => manifest(id, name, id === "eager" ? "eager" : "lazy"),
        ),
        registry: memReg({
            eager: { enabled: true, selectedGeneration: "a" },
            lazy: { enabled: true, selectedGeneration: "b" },
        }),
    });
    await host.start();
    assert.deepEqual(loaded, ["eager:a"]);
    const records = await host.list();
    assert.equal(records.find((r) => r.id === "eager")?.state, "active");
    assert.equal(records.find((r) => r.id === "lazy")?.state, "installed");
    assert.equal(await invokeObj(host, "lazy", "lazy-first-use"), "lazy:b");
    assert.deepEqual(loaded, ["eager:a", "lazy:b"]);
    await host.stop();
});

test("opt-in lazy generation retires only after the last lease is idle and reactivates without changing its catalog", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const registry = memReg({ example: { enabled: true, selectedGeneration: "a" } });
    const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
    let loaded = 0,
        disposed = 0;
    const host = new ExtensionHost({
        objectRegistry: new ObjectRegistry(),
        loader: createLoader(
            async () => {
                loaded++;
                return new ExtensionGeneration({
                    dispose: async () => {
                        disposed++;
                    },
                    generation: "a",
                    manifest: declared,
                    registrations: new ExtensionRegistrationSet([
                        {
                            binding: { invoke: () => "ready" },
                            declaration: capDecl("example"),
                            id: "example",
                            pointId: POINT,
                        },
                    ]),
                });
            },
            async () => declared,
        ),
        registry,
    });
    const leases: ExtensionGenerationLease[] = [];
    const acquire = async () => {
        const r = await host.acquireRegistration(POINT, "example");
        leases.push(r.lease);
        return r;
    };
    try {
        await host.start();
        const first = await acquire(),
            second = await acquire();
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
        const publicState = await host.readPublicState((s) => s);
        assert.equal(disposed, 1);
        assert.equal(loaded, 1);
        assert.equal(publicState.extensions[0]?.state, "installed");
        assert.equal(host.listDeclarations(POINT).length, 1);
        assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
        assert.equal(registry.value.extensions.example?.enabled, true);
        const fresh = await acquire();
        assert.notEqual(fresh.lease.retirementSignal, second.lease.retirementSignal);
        assert.equal(fresh.lease.retirementSignal.aborted, false);
        assert.equal(loaded, 2);
    } finally {
        for (const l of leases) l.release();
        await host.stop();
    }
    assert.equal(disposed, 2);
});

for (const disableBeforeReactivate of [false, true]) {
    test(`idle retirement failure is drained before same-generation reactivation (disable=${disableBeforeReactivate})`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const warning = t.mock.method(console, "warn", () => undefined);
        const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
        let loaded = 0,
            disposed = 0;
        const host = new ExtensionHost({
            objectRegistry: new ObjectRegistry(),
            loader: createLoader(
                async () => {
                    loaded++;
                    if (loaded === 2) assert.equal(disposed, 2);
                    return new ExtensionGeneration({
                        dispose: async () => {
                            disposed++;
                            if (disposed === 1) throw new Error("fixture retirement failure");
                        },
                        generation: "a",
                        manifest: declared,
                        registrations: new ExtensionRegistrationSet([
                            {
                                binding: { invoke: () => "ready" },
                                declaration: capDecl("example"),
                                id: "example",
                                pointId: POINT,
                            },
                        ]),
                    });
                },
                async () => declared,
            ),
            registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
        });
        try {
            await host.start();
            (await host.acquireRegistration(POINT, "example")).lease.release();
            t.mock.timers.tick(100);
            await host.readPublicState((s) => s);
            assert.equal(disposed, 1);
            assert.equal((await host.list())[0]?.retired[0]?.state, "dispose-failed");
            if (disableBeforeReactivate) {
                await host.disable("example");
                assert.equal(host.listDeclarations(POINT).length, 0);
                await host.activateGeneration("example", "a");
            } else {
                (await host.acquireRegistration(POINT, "example")).lease.release();
                assert.equal(warning.mock.callCount(), 1);
            }
            assert.equal(loaded, 2);
            assert.equal(disposed, 2);
            assert.deepEqual((await host.list())[0]?.retired, []);
        } finally {
            await host.stop();
        }
    });
}

test("Extension host can defer eager startup activation when shouldActivateEager returns false", async () => {
    const declared = manifest("access", "a", "eager");
    let loaded = 0;
    const host = new ExtensionHost({
        loader: createLoader(
            async () => {
                loaded++;
                return generation("access", "a", () => "ready", [], "eager");
            },
            async () => declared,
        ),
        registry: memReg({ access: { enabled: true, selectedGeneration: "a" } }),
        shouldActivateEager: () => false,
    });
    try {
        await host.start();
        assert.equal(loaded, 0);
        assert.equal(host.listDeclarations(POINT).length, 1);
        (await host.acquireRegistration(POINT, "access")).lease.release();
        assert.equal(loaded, 1);
    } finally {
        await host.stop();
    }
});

test("Extension eager startup fallback honors a lazy last-known-good activation policy", async () => {
    const loaded: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(name);
                if (name === "broken") throw new Error("broken eager runtime");
                return generation(id, name, () => "good", [], "lazy");
            },
            async (id, name) => manifest(id, name, name === "broken" ? "eager" : "lazy"),
        ),
        registry: memReg({
            example: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "broken",
            },
        }),
    });
    await host.start();
    assert.deepEqual(loaded, ["broken"]);
    const installed = (await host.list())[0]!;
    assert.equal(installed.selectedGeneration, "good");
    assert.equal(installed.activeGeneration, undefined);
    assert.equal(installed.state, "installed");
    assert.equal(await invokeObj(host, "example", "lazy-lkg"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
    await host.stop();
});

test("Extension lazy activation does not treat registry persistence failure as a last-known-good candidate failure", async () => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "selected" },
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
    await assert.rejects(invokeObj(host, "example", "registry-failure"), /registry disk failure/u);
    assert.deepEqual(loaded, ["selected"]);
    const record = (await host.list())[0]!;
    assert.equal(record.state, "failed");
    assert.match(record.failure?.message ?? "", /registry disk failure/u);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "selected");
    await host.stop();
});

test("Extension startup catalogs last-known-good when the selected manifest is unavailable without activating code", async () => {
    const registry = memReg({
        bad: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "broken" },
        healthy: { enabled: true, selectedGeneration: "v1" },
    });
    const disposed: string[] = [],
        loaded: string[] = [],
        manifestReads: string[] = [];
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loaded.push(`${id}:${name}`);
                return generation(id, name, () => `${id}:${name}`, disposed);
            },
            async (id, name) => {
                manifestReads.push(`${id}:${name}`);
                if (id === "bad" && name === "broken") throw new Error("broken manifest");
                return manifest(id, name);
            },
        ),
        registry,
    });
    await host.start();
    const records = await host.list();
    assert.deepEqual(loaded, []);
    assert.deepEqual(manifestReads, ["bad:broken", "bad:good", "healthy:v1"]);
    assert.deepEqual(
        host.listDeclarations(POINT).map(({ extensionId, id }) => ({ extensionId, id })),
        [
            { extensionId: "bad", id: "bad" },
            { extensionId: "healthy", id: "healthy" },
        ],
    );
    for (const id of ["bad", "healthy"]) {
        assert.equal(records.find((r) => r.id === id)?.activeGeneration, undefined);
        assert.equal(records.find((r) => r.id === id)?.state, "installed");
    }
    assert.equal(registry.value.extensions.bad?.selectedGeneration, "good");
    assert.equal(registry.value.extensions.bad?.lastKnownGoodGeneration, "good");
    assert.equal(await invokeObj(host, "bad", "activate-bad"), "bad:good");
    assert.equal(await invokeObj(host, "healthy", "activate-healthy"), "healthy:v1");
    assert.deepEqual(loaded, ["bad:good", "healthy:v1"]);
    await host.stop();
});

test("Extension disable removes new routing immediately while a leased old generation drains", async () => {
    const disposed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
        release = r;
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
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host.start();
    const active = invokeObj(host, "example", "leased");
    await host.disable("example");
    await assert.rejects(host.acquireRegistration(POINT, "example"), /No Extension registration/u);
    assert.equal((await host.list())[0]?.state, "disabled");
    release();
    await active;
    await waitFor(() => disposed.includes("a"));
    await host.stop();
});

test("Extension enable validates lazy catalog without activating code and immediately activates eager generations", async () => {
    const lazyReg = memReg({ example: { enabled: false, selectedGeneration: "a" } });
    let manifestFailure = true;
    const lazyLoaded: string[] = [];
    const lazyHost = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                lazyLoaded.push(name);
                return generation(id, name, () => "enabled", []);
            },
            async (id, name) => {
                if (manifestFailure) throw new Error("enable manifest failed");
                return manifest(id, name);
            },
        ),
        registry: lazyReg,
    });
    await lazyHost.start();
    await assert.rejects(lazyHost.enable("example"), /enable manifest failed/u);
    assert.equal(lazyReg.value.extensions.example?.enabled, false);
    assert.equal((await lazyHost.list())[0]?.state, "disabled");
    assert.deepEqual(lazyLoaded, []);
    manifestFailure = false;
    await lazyHost.enable("example");
    assert.equal(lazyReg.value.extensions.example?.enabled, true);
    assert.equal((await lazyHost.list())[0]?.state, "installed");
    assert.deepEqual(lazyLoaded, []);
    assert.equal(await invokeObj(lazyHost, "example", "enabled"), "enabled");
    assert.deepEqual(lazyLoaded, ["a"]);
    assert.equal((await lazyHost.list())[0]?.state, "active");
    await lazyHost.stop();

    const eagerReg = memReg({ example: { enabled: false, selectedGeneration: "a" } });
    const eagerLoaded: string[] = [];
    const eagerHost = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                eagerLoaded.push(name);
                return generation(id, name, () => "enabled", [], "eager");
            },
            async (id, name) => manifest(id, name, "eager"),
        ),
        registry: eagerReg,
    });
    await eagerHost.start();
    await eagerHost.enable("example");
    assert.deepEqual(eagerLoaded, ["a"]);
    assert.equal(eagerReg.value.extensions.example?.enabled, true);
    assert.equal((await eagerHost.list())[0]?.state, "active");
    assert.equal(await invokeObj(eagerHost, "example", "already-active"), "enabled");
    assert.deepEqual(eagerLoaded, ["a"]);
    await eagerHost.stop();
});

test("selecting generations preserves disabled state and retires eager validation runtime before steady-state", async () => {
    const disabledReg = memReg({ example: { enabled: false, selectedGeneration: "a" } });
    const disabledHost = new ExtensionHost({
        loader: createLoader(async (id, name) => generation(id, name, () => name, [])),
        registry: disabledReg,
    });
    await disabledHost.start();
    await disabledHost.selectGeneration("example", "b");
    assert.equal(disabledReg.value.extensions.example?.enabled, false);
    assert.equal(disabledReg.value.extensions.example?.selectedGeneration, "b");
    const rec = (await disabledHost.list())[0]!;
    assert.equal(rec.enabled, false);
    assert.equal(rec.state, "disabled");
    assert.equal(rec.selectedGeneration, "b");
    await assert.rejects(
        disabledHost.acquireRegistration(POINT, "example"),
        /No Extension registration/u,
    );
    await disabledHost.stop();

    const disposed: string[] = [];
    let loads = 0;
    const eagerHost = new ExtensionHost({
        loader: createLoader(
            async (id, name) => {
                loads++;
                return generation(id, name, () => name, disposed, "eager");
            },
            async (id, name) => manifest(id, name, "eager"),
        ),
        registry: memReg({}),
    });
    await eagerHost.start();
    await eagerHost.selectGeneration("example", "a");
    assert.equal(loads, 2);
    assert.deepEqual(disposed, ["a"]);
    const active = (await eagerHost.list())[0]!;
    assert.equal(active.activeGeneration, "a");
    assert.equal(active.selectedGeneration, "a");
    assert.equal(active.state, "active");
    assert.equal(await invokeObj(eagerHost, "example", "steady-state"), "a");
    assert.equal(loads, 2);
    await eagerHost.stop();
    assert.deepEqual(disposed, ["a", "a"]);
});

test("Extension host recovers from faulted sandbox generations and transient rebuild failures", async (t) => {
    const reg1 = memReg({ example: { enabled: true, selectedGeneration: "a" } });
    let loaded1: ExtensionGeneration | undefined;
    const disposed1: string[] = [];
    let loads1 = 0;
    const host1 = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            loads1++;
            loaded1 = generation(id, name, () => "ok", disposed1);
            return loaded1;
        }),
        registry: reg1,
    });
    await host1.start();
    assert.equal(await invokeObj(host1, "example", "activate"), "ok");
    loaded1!.fault(new Error("sandbox OOM"));
    assert.equal(await invokeObj(host1, "example", "after-recovery"), "ok");
    const rec1 = (await host1.list())[0]!;
    assert.equal(rec1.state, "active");
    assert.equal(rec1.activeGeneration, "a");
    assert.equal(reg1.value.extensions.example?.selectedGeneration, "a");
    assert.equal(loads1, 2);
    await host1.stop();
    assert.deepEqual(disposed1, ["a", "a"]);

    t.mock.method(console, "warn", () => undefined);
    let loaded2: ExtensionGeneration | undefined;
    let loads2 = 0;
    const disposed2: string[] = [];
    const host2 = new ExtensionHost({
        loader: createLoader(async (id, name) => {
            loads2++;
            if (loads2 === 2) throw new Error("temporary sandbox initialization failure");
            loaded2 = generation(id, name, () => "recovered", disposed2);
            return loaded2;
        }),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host2.start();
    assert.equal(await invokeObj(host2, "example", "start"), "recovered");
    loaded2!.fault(new Error("worker health probe timed out"));
    await assert.rejects(
        host2.acquireRegistration(POINT, "example"),
        /worker health probe timed out|temporary sandbox initialization failure/u,
    );
    await new Promise((r) => setTimeout(r, 270));
    assert.equal(await invokeObj(host2, "example", "retry"), "recovered");
    assert.equal(loads2, 3);
    assert.equal((await host2.list())[0]?.state, "active");
    await host2.stop();
    assert.deepEqual(disposed2, ["a", "a"]);
});

test("Extension host waits for every instance resource retirement even when another generation fails", async () => {
    let releaseHealthy!: () => void;
    const healthyGate = new Promise<void>((r) => {
        releaseHealthy = r;
    });
    let healthyCompleted = false;
    const host = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(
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
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({
            failing: { enabled: true, selectedGeneration: "a" },
            healthy: { enabled: true, selectedGeneration: "a" },
        }),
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
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(settled, false);
    assert.equal(healthyCompleted, false);
    releaseHealthy();
    const result = await retirement;
    assert.equal(healthyCompleted, true);
    assert.ok(result.error instanceof AggregateError);
    assert.ok(
        result.error.errors.some(
            (e) =>
                e instanceof Error &&
                /failed to retire host-managed resources/u.test(e.message) &&
                e.cause instanceof Error &&
                /resource retirement failed/u.test(e.cause.message),
        ),
    );
    await host.stop();
});

test("Extension host broadcasts Instance retirement separately from cleanup and reclaims resources after notification failure", async () => {
    const events: string[] = [];
    const host1 = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(
                    id,
                    name,
                    async () => undefined,
                    undefined,
                    async (ev) => {
                        events.push(`${id}:${ev.instance}`);
                    },
                ),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({
            one: { enabled: true, selectedGeneration: "a" },
            two: { enabled: true, selectedGeneration: "a" },
        }),
    });
    await host1.start();
    await host1.reload("one");
    await host1.reload("two");
    await host1.retireInstanceGeneration("local");
    assert.deepEqual(events.sort(), ["one:local", "two:local"]);
    await host1.stop();

    const failEvents: string[] = [];
    const host2 = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(
                    id,
                    name,
                    async () => undefined,
                    async (inst) => {
                        failEvents.push(`resources:${inst}`);
                    },
                    async (ev) => {
                        failEvents.push(`extension:${ev.instance}`);
                        throw new Error("notification failed");
                    },
                ),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host2.start();
    await host2.reload("example");
    await assert.rejects(
        host2.retireInstanceGeneration("local"),
        /failed to handle Instance generation retirement/u,
    );
    assert.deepEqual(failEvents, ["extension:local", "resources:local"]);
    await host2.stop();
});

test("Extension host retains failed generations until cleanup succeeds and reports stop retirement failures", async () => {
    let available = false,
        attempts = 0;
    const host1 = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(id, name, async () => {
                    attempts++;
                    if (!available) throw new Error("fast dispose failure");
                }),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host1.start();
    await host1.reload("example");
    await host1.disable("example");
    await new Promise<void>((r) => setImmediate(r));
    await assert.rejects(host1.forget("example"), /still has active or draining generations/u);
    await assert.rejects(host1.waitForDrain("example"), (e: unknown) =>
        aggregateContains(e, /fast dispose failure/u),
    );
    await assert.rejects(host1.waitForDrain("example"), (e: unknown) =>
        aggregateContains(e, /fast dispose failure/u),
    );
    assert.equal(attempts, 3);
    assert.deepEqual((await host1.list())[0]!.retired, [
        { generation: "a", inFlight: 0, state: "dispose-failed" },
    ]);
    await assert.rejects(host1.forget("example"), /still has active or draining generations/u);
    available = true;
    await host1.waitForDrain("example");
    assert.equal(attempts, 4);
    await host1.forget("example");
    assert.deepEqual(await host1.list(), []);
    await host1.stop();

    const host2 = new ExtensionHost({
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(id, name, async () => {
                    throw new Error("stop dispose failure");
                }),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host2.start();
    await host2.reload("example");
    await assert.rejects(host2.stop(), (e: unknown) =>
        aggregateContains(e, /stop dispose failure/u),
    );
});

test("Extension host snapshots public visibility atomically, ignores retirement chatter, and publishes faults and stop removal", async () => {
    const objectRegistry1 = new ObjectRegistry();
    const host1 = new ExtensionHost({
        objectRegistry: objectRegistry1,
        loader: createLoader(
            async (id, name) => unregisteredGen(id, name, async () => {}),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        }),
    });
    await host1.start();
    let disablePromise!: Promise<void>;
    const beforeDisable = await snapOf(host1, () => {
        disablePromise = host1.disable("example");
        return emptyUi();
    });
    await disablePromise;
    assert.equal(beforeDisable.extensions[0]?.enabled, true);
    assert.equal(beforeDisable.extensions[0]?.state, "installed");
    assert.equal("retired" in (beforeDisable.extensions[0] ?? {}), false);
    const afterDisable = await snapOf(host1, emptyUi);
    assert.equal(afterDisable.extensions[0]?.enabled, false);
    assert.ok(afterDisable.revision > beforeDisable.revision);
    await host1.enable("example");
    await host1.reload("example");
    const rev1 = objectRegistry1.revision;
    await host1.reload("example");
    const afterRetirement = await snapOf(host1, emptyUi);
    assert.ok(afterRetirement.revision >= rev1);
    assert.equal("retired" in (afterRetirement.extensions[0] ?? {}), false);
    await host1.stop();

    let activeGen: ExtensionGeneration | undefined;
    const host2 = new ExtensionHost({
        objectRegistry: new ObjectRegistry(),
        loader: createLoader(
            async (id, name) => {
                activeGen = unregisteredGen(id, name, async () => {});
                return activeGen;
            },
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        }),
    });
    await host2.start();
    await host2.reload("example");
    const beforeFault = await snapOf(host2, emptyUi);
    activeGen!.fault(new Error("runtime fault"));
    const afterFault = await snapOf(host2, emptyUi);
    assert.equal(afterFault.extensions[0]?.state, "active");
    assert.equal(afterFault.extensions[0]?.failure, undefined);
    assert.ok(afterFault.revision > beforeFault.revision);
    await host2.stop();

    let disposeCount = 0;
    const host3 = new ExtensionHost({
        objectRegistry: new ObjectRegistry(),
        loader: createLoader(
            async (id, name) =>
                unregisteredGen(id, name, async () => {
                    disposeCount++;
                    if (disposeCount === 1) throw new Error("retired generation dispose failure");
                }),
            async (id, name) => emptyManifest(id, name),
        ),
        registry: memReg({
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        }),
    });
    await host3.start();
    await host3.reload("example");
    const beforeRetFail = await snapOf(host3, emptyUi);
    await host3.reload("example");
    await new Promise<void>((r) => setImmediate(r));
    const afterRetFail = await snapOf(host3, emptyUi);
    assert.equal(afterRetFail.extensions[0]?.state, "active");
    assert.equal(afterRetFail.extensions[0]?.failure, undefined);
    assert.ok(afterRetFail.revision >= beforeRetFail.revision);
    await host3.waitForDrain("example");
    assert.equal(disposeCount, 2);
    assert.deepEqual((await host3.list())[0]!.retired, []);
    await host3.stop();

    const objectRegistry4 = new ObjectRegistry();
    const host4 = new ExtensionHost({
        objectRegistry: objectRegistry4,
        loader: createLoader(async () => {
            throw new Error("lazy catalog must not load runtime code");
        }),
        registry: memReg({ example: { enabled: true, selectedGeneration: "a" } }),
    });
    await host4.start();
    const snap4 = await snapOf(host4, emptyUi);
    assert.equal(snap4.extensions[0]?.state, "installed");
    assert.deepEqual(
        host4.listDeclarations(POINT).map(({ extensionId }) => extensionId),
        ["example"],
    );
    const rev4 = objectRegistry4.revision;
    await host4.stop();
    assert.ok(objectRegistry4.revision > rev4);
});
